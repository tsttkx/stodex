import { expect, test } from "bun:test"
import path from "node:path"
import { asc, eq } from "drizzle-orm"
import { Cause, DateTime, Deferred, Effect, Exit, Fiber, Stream } from "effect"
import { LLM, LLMError, LLMEvent, Message, Model, ProviderInternalReason } from "@stodex-ai/llm"
import { route } from "@stodex-ai/llm/protocols/openai-chat"
import { Project } from "@stodex-ai/schema/project"
import { Database } from "../src/database/database"
import { AppNodeBuilder } from "../src/effect/app-node-builder"
import { LayerNode } from "../src/effect/layer-node"
import { EventV2 } from "../src/event"
import { EventTable } from "../src/event/sql"
import { Hook } from "../src/hook"
import { ProjectTable } from "../src/project/sql"
import { AbsolutePath } from "../src/schema"
import { SessionCompaction } from "../src/session/compaction"
import { compactionStatus } from "../src/session/compaction-status"
import { SessionEvent } from "../src/session/event"
import { SessionMessage } from "../src/session/message"
import { SessionProjector } from "../src/session/projector"
import { SessionMemoryPrompt } from "../src/session/runner/session-memory-prompt"
import { toLLMMessages } from "../src/session/runner/to-llm-message"
import { SessionSchema } from "../src/session/schema"
import { SessionMessageTable, SessionTable } from "../src/session/sql"
import { SessionStore } from "../src/session/store"
import { tmpdir } from "./fixture/tmpdir"

test.each(["model-cleanup", "memory-cleanup", "incomplete-summary", "restore-failure", "provider-error", "retry-success", "retry-cancelled", "memory-missing-cursor", "memory-advanced-cursor"] as const)(
  "compaction preserves the correct durable failure boundary: %s",
  async (mode) => {
    await using tmp = await tmpdir()
    const layer = AppNodeBuilder.build(
      LayerNode.group([Database.node, EventV2.node, SessionProjector.node, SessionStore.node]),
      [[Database.node, Database.layerFromPath(path.join(tmp.path, "compaction.sqlite"))]],
    )
    const summary = "## Objective\n- Finish the parser review and report its verified findings."
    const error =
      mode === "provider-error" ? "SessionCompaction.summary: server_error: upstream overloaded"
        : mode === "incomplete-summary"
        ? "SessionCompaction.summary: Compaction did not produce a complete summary"
        : "cleanup unavailable"
    const committed = mode === "model-cleanup" || mode === "memory-cleanup"
    const fallback = mode === "memory-missing-cursor" || mode === "memory-advanced-cursor"
    const requestID = mode === "incomplete-summary" ? undefined : `compact-request-${mode}`
    await Bun.write(path.join(tmp.path, "summary.md"), summary)
    await Effect.runPromise(
      Effect.gen(function* () {
        const database = yield* Database.Service
        const events = yield* EventV2.Service
        const sessions = yield* SessionStore.Service
        const sessionID = SessionSchema.ID.create()
        const retrying = yield* Deferred.make<void>()
        const calls: string[] = []
        const cursor = { reads: 0 }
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
          mode === "memory-cleanup" || fallback
            ? [
                "Build an order and inventory system; the previous resource platform task has been replaced.",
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
            stream: (_request, options) => {
              calls.push("summary")
              if (fallback) expect(JSON.stringify(_request.messages)).toContain("Build an order and inventory system")
              const output = Stream.fromIterable<LLMEvent>(mode === "provider-error" ? [
                LLMEvent.providerError({ message: "server_error: upstream overloaded" }),
              ] : [
                LLMEvent.stepStart({ index: 0 }),
                LLMEvent.textStart({ id: "summary" }),
                LLMEvent.textDelta({ id: "summary", text: summary }),
                LLMEvent.textEnd({ id: "summary" }),
                LLMEvent.finish({ reason: mode === "incomplete-summary" ? "length" : "stop" }),
              ])
              if (mode !== "provider-error" && mode !== "retry-success" && mode !== "retry-cancelled") return output
              return Stream.unwrap(Effect.gen(function* () {
                if (!options?.onRetry) return yield* Effect.die("Compaction did not register a retry observer")
                yield* options.onRetry({
                  attempt: 1, maxRetries: 2, delayMs: 60_000,
                  error: new LLMError({
                    module: "CompactionFixture", method: "stream",
                    reason: new ProviderInternalReason({ message: "upstream overloaded", status: 503 }),
                  }),
                })
                yield* Deferred.succeed(retrying, undefined)
                if (mode === "retry-cancelled") yield* Effect.never
                return output
              }))
            },
          },
          sessionMemory: {
            waitForExtraction: () => Effect.void,
            memory: () =>
              mode === "memory-cleanup" || fallback
                ? Effect.promise(() => Bun.file(path.join(tmp.path, "summary.md")).text())
                : Effect.succeed(undefined),
            empty: (content) => Effect.promise(() => SessionMemoryPrompt.empty(content, tmp.path)),
            memoryPath: () => path.join(tmp.path, "summary.md"),
            lastSummarizedMessageID: () => {
              cursor.reads++
              if (mode === "memory-missing-cursor") return undefined
              if (mode === "memory-advanced-cursor" && cursor.reads > 1) return before.at(-1)?.id
              return before[mode === "memory-cleanup" ? 1 : 0]?.id
            },
            resetLastSummarizedMessageID: () =>
              Effect.sync(() => calls.push("reset")).pipe(
                Effect.andThen(mode === "memory-cleanup" ? Effect.die(new Error(error)) : Effect.void),
              ),
          },
        })
        if (mode === "model-cleanup") {
          const compacted = yield* compaction.compactIfNeeded({
            sessionID,
            model,
            entries: before.map((message, seq) => ({ message, seq })),
            request: LLM.request({
              model,
              messages: [Message.make({
                role: "tool",
                content: [{
                  type: "tool-result", id: "pdf-pages", name: "pdf_render_pages",
                  result: { type: "content", value: Array.from({ length: 4 }, () => ({
                    type: "file", mime: "image/png", uri: `data:image/png;base64,${"A".repeat(500_000)}`,
                  })) },
                }],
              })],
            }),
          })
          expect(compacted).toBe(false)
          expect(calls).toEqual([])
          expect(yield* sessions.context(sessionID)).toEqual(before)
        }
        const operation = compaction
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
        const result = mode === "retry-cancelled" ? yield* Effect.gen(function* () {
          const fiber = yield* operation.pipe(Effect.forkChild)
          yield* Deferred.await(retrying)
          expect(yield* compactionStatus(database.db, sessionID)).toMatchObject({ state: "running", responseLength: 0 })
          yield* Fiber.interrupt(fiber)
          return yield* Fiber.await(fiber)
        }) : yield* operation.pipe(Effect.exit)
        expect(Exit.isSuccess(result)).toBe(committed || mode === "retry-success" || fallback)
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
        if (fallback) {
          expect(failures).toHaveLength(0)
          expect(completed).toHaveLength(1)
          expect(calls.filter((call) => call === "summary")).toHaveLength(1)
          expect(calls.filter((call) => call === "reset")).toHaveLength(1)
          expect((yield* sessions.context(sessionID)).find((message) => message.type === "compaction")?.summary).toBe(summary)
          return
        }
        if (mode === "provider-error" || mode === "retry-success" || mode === "retry-cancelled") {
          const retries = history.filter(event => event.type === EventV2.versionedType(SessionEvent.Retried.type, 1))
          expect(retries).toHaveLength(1)
          expect(retries[0]?.data).toMatchObject({
            sessionID, compactionMessageID: starts[0]?.data.messageID,
            attempt: 1, maxRetries: 2, delayMs: 60_000,
            error: { message: "upstream overloaded", statusCode: 503, isRetryable: true },
          })
          expect(starts[0]!.seq).toBeLessThan(retries[0]!.seq)
        }
        if (mode === "retry-success" || mode === "retry-cancelled") {
          expect(failures).toHaveLength(mode === "retry-cancelled" ? 1 : 0)
          expect(completed).toHaveLength(mode === "retry-success" ? 1 : 0)
          expect(calls.filter(call => call === "summary")).toHaveLength(1)
          if (mode === "retry-success") {
            expect((yield* sessions.context(sessionID)).find(message => message.type === "compaction")?.summary).toBe(summary)
          } else {
            expect(yield* compactionStatus(database.db, sessionID)).toBeNull()
            expect(Exit.isFailure(result) && Cause.hasInterruptsOnly(result.cause)).toBe(true)
            expect(failures[0]?.data).toMatchObject({ messageID: starts[0]?.data.messageID, interrupted: true })
            const history = yield* sessions.context(sessionID)
            expect(history.filter(message => message.type !== "synthetic" || message.metadata?.modelVisible !== false)).toEqual(before)
            expect(history.at(-1)).toMatchObject({ type: "synthetic", metadata: { modelVisible: false },
              text: "Compaction interrupted before the summary was saved. Original conversation history is available." })
            // A historical start from a vanished host is not a committed summary or live work.
            const orphan = SessionMessage.ID.create()
            yield* events.publish(SessionEvent.Compaction.Started, { sessionID, messageID: orphan, reason: "auto", timestamp: yield* DateTime.now })
            expect(yield* compactionStatus(database.db, sessionID)).toMatchObject({ state: "unconfirmed", messageID: orphan })
          }
          return
        }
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
        if (committed) {
          expect(after.find((message) => message.type === "compaction")?.summary).toBe(summary)
          expect(calls.filter((call) => call === "reset")).toHaveLength(1)
        }
        if (!committed) expect(calls).not.toContain("reset")
        if (!committed) expect(after.filter((message) => !message.metadata?.compactionFailure)).toEqual(before)
        expect(JSON.stringify(toLLMMessages(after, model))).not.toContain(error)
        expect(calls.filter((call) => call === "summary")).toHaveLength(mode === "memory-cleanup" ? 0 : 1)
        if (mode === "memory-cleanup") expect(calls).toEqual(["preCompact", "sessionStart", "reset"])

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
