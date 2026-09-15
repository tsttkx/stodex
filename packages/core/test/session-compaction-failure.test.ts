import { expect, test } from "bun:test"
import path from "node:path"
import { asc, eq } from "drizzle-orm"
import { DateTime, Effect, Exit, Stream } from "effect"
import { LLM, LLMEvent, Model } from "@opencode-ai/llm"
import { route } from "@opencode-ai/llm/protocols/openai-chat"
import { Project } from "@opencode-ai/schema/project"
import { Database } from "../src/database/database"
import { AppNodeBuilder } from "../src/effect/app-node-builder"
import { LayerNode } from "../src/effect/layer-node"
import { EventV2 } from "../src/event"
import { EventTable } from "../src/event/sql"
import { Hook } from "../src/hook"
import { ProjectTable } from "../src/project/sql"
import { AbsolutePath } from "../src/schema"
import { SessionCompaction } from "../src/session/compaction"
import { SessionEvent } from "../src/session/event"
import { SessionMessage } from "../src/session/message"
import { SessionProjector } from "../src/session/projector"
import { SessionMemoryPrompt } from "../src/session/runner/session-memory-prompt"
import { toLLMMessages } from "../src/session/runner/to-llm-message"
import { SessionSchema } from "../src/session/schema"
import { SessionMessageTable, SessionTable } from "../src/session/sql"
import { SessionStore } from "../src/session/store"
import { tmpdir } from "./fixture/tmpdir"

test.each(["model-cleanup", "memory-cleanup", "incomplete-summary", "restore-failure"] as const)(
  "compaction preserves the correct durable failure boundary: %s",
  async (mode) => {
    await using tmp = await tmpdir()
    const layer = AppNodeBuilder.build(
      LayerNode.group([Database.node, EventV2.node, SessionProjector.node, SessionStore.node]),
      [[Database.node, Database.layerFromPath(path.join(tmp.path, "compaction.sqlite"))]],
    )
    const summary = "## Objective\n- Finish the parser review and report its verified findings."
    const error =
      mode === "incomplete-summary"
        ? "SessionCompaction.summary: Compaction did not produce a complete summary"
        : "cleanup unavailable"
    const committed = mode === "model-cleanup" || mode === "memory-cleanup"
    const requestID = mode === "incomplete-summary" ? undefined : `compact-request-${mode}`
    await Bun.write(path.join(tmp.path, "summary.md"), summary)
    await Effect.runPromise(
      Effect.gen(function* () {
        const database = yield* Database.Service
        const events = yield* EventV2.Service
        const sessions = yield* SessionStore.Service
        const sessionID = SessionSchema.ID.create()
        const calls: string[] = []
        const unused = () => Effect.die("Unexpected hook in compaction boundary test")
        const hooks = Hook.Service.of({
          hasStop: false,
          preToolUse: unused,
          postToolUse: unused,
          postToolUseFailure: unused,
          permissionDenied: unused,
          permissionRequest: unused,
          userPromptSubmit: unused,
          stop: unused,
          taskCreated: unused,
          taskCompleted: unused,
          addSession: unused,
          removeSession: unused,
          clearSession: unused,
          register: unused,
          unregister: unused,
          addFunction: unused,
          removeFunction: unused,
          preCompact: () =>
            Effect.sync(() => {
              calls.push("preCompact")
              return { executions: [] }
            }),
          postCompact: () =>
            Effect.sync(() => calls.push("postCompact")).pipe(
              Effect.andThen(
                mode === "model-cleanup" ? Effect.die(new Error(error)) : Effect.succeed({ executions: [] }),
              ),
            ),
          sessionStart: () =>
            Effect.sync(() => calls.push("sessionStart")).pipe(
              Effect.andThen(
                mode === "restore-failure"
                  ? Effect.die(new Error(error))
                  : Effect.succeed({
                      executions: [],
                      additionalContexts: [],
                      watchPaths: [],
                    }),
              ),
            ),
        })
        yield* database.db
          .insert(ProjectTable)
          .values({
            id: Project.ID.global,
            worktree: AbsolutePath.make(tmp.path),
            sandboxes: [],
          })
          .run()
        yield* database.db
          .insert(SessionTable)
          .values({
            id: sessionID,
            project_id: Project.ID.global,
            slug: "compact-failure",
            directory: tmp.path,
            title: "Compaction boundary",
            version: "test",
          })
          .run()
        const texts =
          mode === "memory-cleanup"
            ? [
                "Discarded investigation. ".repeat(3_000),
                ...Array.from(
                  { length: 5 },
                  (_, index) => `Recent checkpoint ${index}: ${"preserved detail ".repeat(700)}`,
                ),
              ]
            : ["Review the parser. Preserve the required verification and final report."]
        for (const text of texts)
          yield* events.publish(SessionEvent.Synthetic, {
            sessionID,
            messageID: SessionMessage.ID.create(),
            timestamp: yield* DateTime.now,
            text,
            metadata: { modelVisible: true },
          })
        const before = yield* sessions.context(sessionID)
        const model = Model.make({
          id: "compact-boundary",
          provider: "controlled",
          route: route.with({ limits: { context: 200_000, output: 4_000 } }),
        })
        const compaction = SessionCompaction.make({
          events,
          hooks,
          config: [],
          llm: {
            stream: () => {
              calls.push("summary")
              return Stream.fromIterable([
                LLMEvent.stepStart({ index: 0 }),
                LLMEvent.textStart({ id: "summary" }),
                LLMEvent.textDelta({ id: "summary", text: summary }),
                LLMEvent.textEnd({ id: "summary" }),
                LLMEvent.finish({ reason: mode === "incomplete-summary" ? "length" : "stop" }),
              ])
            },
          },
          sessionMemory: {
            waitForExtraction: () => Effect.void,
            memory: () =>
              mode === "memory-cleanup"
                ? Effect.promise(() => Bun.file(path.join(tmp.path, "summary.md")).text())
                : Effect.succeed(undefined),
            empty: (content) => Effect.promise(() => SessionMemoryPrompt.empty(content, tmp.path)),
            memoryPath: () => path.join(tmp.path, "summary.md"),
            lastSummarizedMessageID: () => before[0]?.id,
            resetLastSummarizedMessageID: () =>
              Effect.sync(() => calls.push("reset")).pipe(
                Effect.andThen(mode === "memory-cleanup" ? Effect.die(new Error(error)) : Effect.void),
              ),
          },
        })
        const result = yield* compaction
          .compactNow({
            sessionID,
            requestID,
            model,
            reason: "manual",
            entries: before.map((message, seq) => ({ message, seq })),
            request: LLM.request({
              model,
              querySource: "repl_main_thread",
              messages: toLLMMessages(before, model),
              tools: [],
            }),
          })
          .pipe(Effect.exit)
        expect(Exit.isSuccess(result)).toBe(committed)
        if (Exit.isSuccess(result)) expect(result.value).toBe(true)
        const history = yield* database.db
          .select({
            id: EventTable.id,
            type: EventTable.type,
            seq: EventTable.seq,
            aggregateID: EventTable.aggregate_id,
            data: EventTable.data,
          })
          .from(EventTable)
          .where(eq(EventTable.aggregate_id, sessionID))
          .orderBy(asc(EventTable.seq))
        const failures = history.filter(
          (event) => event.type === EventV2.versionedType(SessionEvent.Compaction.Failed.type, 1),
        )
        const starts = history.filter(
          (event) => event.type === EventV2.versionedType(SessionEvent.Compaction.Started.type, 1),
        )
        expect(starts).toHaveLength(1)
        expect(starts[0]?.data.requestID).toBe(requestID)
        const completed = history.filter(
          (event) => event.type === EventV2.versionedType(SessionEvent.Compaction.Ended.type, 1),
        )
        expect(failures).toHaveLength(1)
        expect(failures[0]?.data.requestID).toBe(requestID)
        expect(failures[0]?.data.messageID).toBe(starts[0]?.data.messageID)
        expect(failures[0]?.data.messageID).not.toBe(requestID)
        expect(failures[0]?.data.error).toBe(error)
        expect(failures[0]?.data.committed).toBe(committed ? true : undefined)
        expect(completed).toHaveLength(committed ? 1 : 0)
        if (committed) expect(completed[0]!.seq).toBeLessThan(failures[0]!.seq)
        const after = yield* sessions.context(sessionID)
        const failure = after.find((message) => message.metadata?.compactionFailure)
        expect(failure).toMatchObject({
          type: "synthetic",
          text: committed
            ? `Conversation compacted; cleanup failed: ${error}\nThe summary is saved. You can continue the conversation.`
            : `Compaction failed: ${error}\nConversation history is preserved. Retry with /compact.`,
          metadata: {
            modelVisible: false,
            displayRole: "assistant",
            compactionFailure: { reason: "manual", ...(committed ? { committed: true } : {}) },
          },
        })
        if (committed) expect(after.find((message) => message.type === "compaction")?.summary).toBe(summary)
        if (!committed) expect(after.filter((message) => !message.metadata?.compactionFailure)).toEqual(before)
        expect(JSON.stringify(toLLMMessages(after, model))).not.toContain(error)
        expect(calls.filter((call) => call === "summary")).toHaveLength(mode === "memory-cleanup" ? 0 : 1)
        if (mode === "memory-cleanup") expect(calls).toEqual(["sessionStart", "reset"])

        yield* database.db.delete(SessionMessageTable).where(eq(SessionMessageTable.session_id, sessionID)).run()
        yield* events.remove(sessionID)
        expect(yield* sessions.context(sessionID)).toEqual([])
        yield* events.replayAll(history)
        expect(yield* sessions.context(sessionID)).toEqual(after)
        expect(
          yield* database.db
            .select({ data: EventTable.data })
            .from(EventTable)
            .where(eq(EventTable.type, EventV2.versionedType(SessionEvent.Compaction.Failed.type, 1))),
        ).toEqual(failures.map((event) => ({ data: event.data })))
      }).pipe(Effect.provide(layer), Effect.scoped),
    )
  },
  30_000,
)
