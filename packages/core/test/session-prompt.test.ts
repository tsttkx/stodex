import { describe, expect } from "bun:test"
import { DateTime, Effect, Fiber, Layer, Stream } from "effect"
import { eq } from "drizzle-orm"
import { Database } from "@stodex-ai/core/database/database"
import { BackgroundJob } from "@stodex-ai/core/background-job"
import { AppNodeBuilder } from "@stodex-ai/core/effect/app-node-builder"
import { LayerNode } from "@stodex-ai/core/effect/layer-node"
import { EventV2 } from "@stodex-ai/core/event"
import { EventTable } from "@stodex-ai/core/event/sql"
import { SessionEvent } from "@stodex-ai/core/session/event"
import { Project } from "@stodex-ai/core/project"
import { ProjectTable } from "@stodex-ai/core/project/sql"
import { AbsolutePath } from "@stodex-ai/core/schema"
import { SessionV2 } from "@stodex-ai/core/session"
import { Prompt } from "@stodex-ai/core/session/prompt"
import { SessionMessage } from "@stodex-ai/core/session/message"
import { SessionProjector } from "@stodex-ai/core/session/projector"
import { SessionExecution } from "@stodex-ai/core/session/execution"
import { SessionInput } from "@stodex-ai/core/session/input"
import { SessionInputTable, SessionMessageTable, SessionTable } from "@stodex-ai/core/session/sql"
import { SessionStore } from "@stodex-ai/core/session/store"
import { SessionPlugin } from "@stodex-ai/core/plugin/session"
import { testEffect } from "./lib/effect"

const executionCalls: SessionV2.ID[] = []
const interruptCalls: SessionV2.ID[] = []
const waitCalls: SessionV2.ID[] = []
const wakeCalls: SessionV2.ID[] = []
const activeSessions = new Set<SessionV2.ID>()
const execution = Layer.succeed(
  SessionExecution.Service,
  SessionExecution.Service.of({
      summarize: () => Effect.die("unused"),
    active: Effect.sync(() => new Set(activeSessions)),
    compact: () => Effect.void,
    shell: () => Effect.void,
    resume: (sessionID) =>
      Effect.sync(() => {
        executionCalls.push(sessionID)
      }),
    interrupt: (sessionID) =>
      Effect.sync(() => {
        interruptCalls.push(sessionID)
      }),
    wait: (sessionID) =>
      Effect.sync(() => {
        waitCalls.push(sessionID)
      }),
    wake: (sessionID) =>
      Effect.sync(() => {
        wakeCalls.push(sessionID)
      }),
  }),
)
const it = testEffect(
  AppNodeBuilder.build(
    LayerNode.group([
      Database.node,
      BackgroundJob.node,
      EventV2.node,
      SessionProjector.node,
      SessionStore.node,
      SessionV2.node,
      SessionPlugin.node,
    ]),
    [[SessionExecution.node, execution]],
  ),
)
const sessionID = SessionV2.ID.make("ses_prompt_test")
const messageID = SessionMessage.ID.create()

const setup = Effect.gen(function* () {
  const { db } = yield* Database.Service
  yield* db
    .insert(ProjectTable)
    .values({ id: Project.ID.global, worktree: AbsolutePath.make("/project"), sandboxes: [] })
    .onConflictDoNothing()
    .run()
    .pipe(Effect.orDie)
  yield* db
    .insert(SessionTable)
    .values({
      id: sessionID,
      project_id: Project.ID.global,
      slug: "test",
      directory: "/project",
      title: "test",
      version: "test",
    })
    .onConflictDoNothing()
    .run()
    .pipe(Effect.orDie)
})

const admitted = (id: SessionMessage.ID) => Database.Service.use(({ db }) => SessionInput.find(db, id))
const admittedCount = Database.Service.use(({ db }) =>
  db
    .select()
    .from(SessionInputTable)
    .all()
    .pipe(
      Effect.orDie,
      Effect.map((rows) => rows.length),
    ),
)
const eventCount = (type: string) =>
  Database.Service.use(({ db }) =>
    db
      .select()
      .from(EventTable)
      .where(eq(EventTable.type, type))
      .all()
      .pipe(
        Effect.orDie,
        Effect.map((rows) => rows.length),
      ),
  )

describe("SessionV2.prompt", () => {
  it.effect("activates a saved input without admitting again or forcing a history resume", () =>
    Effect.gen(function* () {
      yield* setup
      const session = yield* SessionV2.Service
      const database = yield* Database.Service
      const events = yield* EventV2.Service
      wakeCalls.length = 0
      executionCalls.length = 0
      const input = yield* session.prompt({ sessionID, prompt: { text: "Saved before host startup" }, resume: false })
      const count = yield* admittedCount
      expect(wakeCalls).toEqual([])
      yield* session.activateInput({ sessionID, id: input.id })
      expect(wakeCalls).toEqual([sessionID])
      expect(yield* admittedCount).toBe(count)
      expect(executionCalls).toEqual([])
      yield* SessionInput.promoteSteers(database.db, events, sessionID, input.admittedSeq)
      // Lost HTTP acknowledgements may be retried after execution has finished.
      yield* session.activateInput({ sessionID, id: input.id })
      expect(wakeCalls).toEqual([sessionID])
      expect(executionCalls).toEqual([])
    }),
    30_000,
  )

  it.effect("activation ignores cancelled and held inputs without opening their runtime", () =>
    Effect.gen(function* () {
      yield* setup
      const session = yield* SessionV2.Service
      const database = yield* Database.Service
      const events = yield* EventV2.Service
      const input = yield* session.prompt({ sessionID, prompt: { text: "Cancel during startup", execution: { interactive: true } }, resume: false })
      yield* session.interrupt(sessionID, [input.id])
      const held = yield* SessionInput.admit(database.db, events, {
        id: SessionMessage.ID.create(), sessionID, prompt: { text: "Not released" }, delivery: "steer", held: true,
      })
      wakeCalls.length = 0
      executionCalls.length = 0
      const metadata = (yield* session.get(sessionID)).metadata
      yield* session.activateInput({ sessionID, id: input.id })
      yield* session.activateInput({ sessionID, id: held.id })
      expect(wakeCalls).toEqual([])
      expect(executionCalls).toEqual([])
      expect((yield* session.get(sessionID)).metadata).toEqual(metadata)
    }),
  )

  it.effect("activation rejects unknown input IDs without waking old history", () =>
    Effect.gen(function* () {
      yield* setup
      const session = yield* SessionV2.Service
      wakeCalls.length = 0
      const result = yield* session.activateInput({ sessionID, id: SessionMessage.ID.create() }).pipe(Effect.flip)
      expect(result._tag).toBe("Session.PromptConflictError")
      expect(wakeCalls).toEqual([])
    }),
  )

  it.effect("exposes the execution registry", () =>
    Effect.gen(function* () {
      activeSessions.add(sessionID)
      expect(Array.from(yield* (yield* SessionV2.Service).active)).toEqual([sessionID])
    }).pipe(Effect.ensuring(Effect.sync(() => activeSessions.clear()))),
  )

  it.effect("delegates execution continuation through SessionExecution", () =>
    Effect.gen(function* () {
      yield* setup
      const session = yield* SessionV2.Service
      executionCalls.length = 0
      wakeCalls.length = 0
      yield* session.resume(sessionID)
      expect(executionCalls).toEqual([sessionID])
      expect(wakeCalls).toEqual([])
    }),
  )

  it.effect("delegates process-local interruption through SessionExecution", () =>
    Effect.gen(function* () {
      yield* setup
      const session = yield* SessionV2.Service
      interruptCalls.length = 0

      yield* session.interrupt(sessionID)
      expect(interruptCalls).toEqual([sessionID])
      expect(yield* session.messages({ sessionID })).toEqual([])
    }),
  )

  it.effect("interrupt cancels queued interactive inputs durably without cancelling programmatic work", () =>
    Effect.gen(function* () {
      yield* setup
      const session = yield* SessionV2.Service
      const database = yield* Database.Service
      const events = yield* EventV2.Service
      const promoted = yield* session.prompt({
        sessionID, prompt: { text: "Already visible", execution: { interactive: true } }, resume: false,
      })
      yield* SessionInput.promoteSteers(database.db, events, sessionID, promoted.admittedSeq)
      const pending = yield* Effect.forEach(["steer", "queue"] as const, delivery => session.prompt({
        sessionID, prompt: { text: delivery, execution: { interactive: true } }, delivery, resume: false,
      }))
      const programmatic = yield* session.prompt({ sessionID, prompt: { text: "Programmatic work" }, resume: false })
      const held = yield* SessionInput.admit(database.db, events, {
        id: SessionMessage.ID.create(), sessionID, prompt: { text: "Held input", execution: { interactive: true } },
        delivery: "steer", held: true,
      })

      const next = yield* session.prompt({
        sessionID, prompt: { text: "After Escape", execution: { interactive: true } }, resume: false,
      })
      const ids = [...pending.map(input => input.id), promoted.id, programmatic.id, held.id]
      expect(yield* session.interrupt(sessionID, ids)).toEqual(pending.map(input => input.id))
      expect(yield* session.interrupt(sessionID, ids)).toEqual(pending.map(input => input.id))

      for (const input of pending) {
        expect((yield* admitted(input.id))?.cancelledSeq).toBeDefined()
        expect((yield* admitted(input.id))?.promotedSeq).toBeUndefined()
      }
      expect((yield* admitted(promoted.id))?.cancelledSeq).toBeUndefined()
      expect((yield* admitted(programmatic.id))?.cancelledSeq).toBeUndefined()
      expect((yield* admitted(held.id))?.cancelledSeq).toBeUndefined()
      expect(yield* eventCount("session.next.prompt.decided.1")).toBe(2)

      expect((yield* admitted(next.id))?.cancelledSeq).toBeUndefined()
      yield* SessionInput.promoteSteers(database.db, events, sessionID, next.admittedSeq)
      expect((yield* admitted(next.id))?.promotedSeq).toBeDefined()
      expect(yield* SessionInput.nextPending(database.db, sessionID, "queue")).toBeUndefined()
      for (const input of pending) expect((yield* admitted(input.id))?.promotedSeq).toBeUndefined()
    }),
  )

  it.effect("interrupts background jobs owned by descendant Sessions", () =>
    Effect.gen(function* () {
      yield* setup
      const session = yield* SessionV2.Service
      const jobs = yield* BackgroundJob.Service
      const childID = SessionV2.ID.make("ses_prompt_child")
      const grandchildID = SessionV2.ID.make("ses_prompt_grandchild")
      yield* jobs.start({
        id: "task_prompt_child",
        type: "task",
        metadata: { parentSessionId: sessionID, sessionId: childID },
        run: Effect.never,
      })
      yield* jobs.start({
        id: "task_prompt_grandchild",
        type: "task",
        metadata: { parentSessionId: childID, sessionId: grandchildID },
        run: Effect.never,
      })
      yield* jobs.start({
        id: "task_prompt_unrelated",
        type: "task",
        metadata: { parentSessionId: "ses_other", sessionId: "ses_other_child" },
        run: Effect.never,
      })

      yield* session.interrupt(sessionID)

      expect((yield* jobs.get("task_prompt_child"))?.status).toBe("cancelled")
      expect((yield* jobs.get("task_prompt_grandchild"))?.status).toBe("cancelled")
      expect((yield* jobs.get("task_prompt_unrelated"))?.status).toBe("running")
      yield* jobs.cancel("task_prompt_unrelated")
    }),
  )

  it.effect("waits through SessionExecution without starting execution", () =>
    Effect.gen(function* () {
      yield* setup
      const session = yield* SessionV2.Service
      executionCalls.length = 0
      waitCalls.length = 0

      yield* session.wait(sessionID)

      expect(waitCalls).toEqual([sessionID])
      expect(executionCalls).toEqual([])
    }),
  )

  it.effect("delegates interruption without requiring a recorded Session", () =>
    Effect.gen(function* () {
      const session = yield* SessionV2.Service
      interruptCalls.length = 0

      yield* session.interrupt(SessionV2.ID.make("ses_missing"))
      expect(interruptCalls).toEqual([SessionV2.ID.make("ses_missing")])
    }),
  )

  it.effect("durably admits one user message before transcript promotion", () =>
    Effect.gen(function* () {
      yield* setup
      const session = yield* SessionV2.Service

      const message = yield* session.prompt({
        sessionID,
        prompt: Prompt.make({ text: "Fix the failing tests" }),
        resume: false,
      })

      expect(message.prompt.text).toBe("Fix the failing tests")
      expect(yield* session.messages({ sessionID })).toEqual([])
      expect(yield* admitted(message.id)).toMatchObject({
        id: message.id,
        sessionID,
        prompt: { text: "Fix the failing tests" },
        delivery: "steer",
      })
    }),
  )

  it.effect("resolves attachment MIME before admission", () =>
    Effect.gen(function* () {
      yield* setup
      const session = yield* SessionV2.Service

      const message = yield* session.prompt({
        sessionID,
        prompt: {
          text: "Inspect this image",
          files: [{ uri: "data:image/png;base64,aGVsbG8=", name: "image.png" }],
        },
        resume: false,
      })

      expect(message.prompt.files).toEqual([
        { uri: "data:image/png;base64,aGVsbG8=", name: "image.png", mime: "image/png" },
      ])
      expect((yield* admitted(message.id))?.prompt.files).toEqual(message.prompt.files)
    }),
  )

  it.effect("streams durable Session events after an aggregate sequence", () =>
    Effect.gen(function* () {
      yield* setup
      const session = yield* SessionV2.Service
      const events = yield* EventV2.Service
      const { db } = yield* Database.Service
      const fiber = yield* session.events({ sessionID }).pipe(Stream.take(4), Stream.runCollect, Effect.forkScoped)
      yield* Effect.yieldNow

      yield* session.prompt({ sessionID, prompt: Prompt.make({ text: "First" }), resume: false })
      yield* session.prompt({ sessionID, prompt: Prompt.make({ text: "Second" }), resume: false })
      yield* SessionInput.promoteSteers(db, events, sessionID, Number.MAX_SAFE_INTEGER)
      const streamed = Array.from(yield* Fiber.join(fiber))

      expect(streamed.map((event) => [event.durable?.seq, event.type])).toEqual([
        [0, "session.next.prompt.admitted"],
        [1, "session.next.prompt.admitted"],
        [2, "session.next.prompted"],
        [3, "session.next.prompted"],
      ])
      expect(
        Array.from(
          yield* session
            .events({ sessionID, after: streamed[0]!.durable?.seq })
            .pipe(Stream.take(1), Stream.runCollect),
        ).map((event) => [event.durable?.seq, event.type]),
      ).toEqual([[1, "session.next.prompt.admitted"]])
    }),
  )

  it.effect("resumes through a recorded message without appending another prompt", () =>
    Effect.gen(function* () {
      yield* setup
      const session = yield* SessionV2.Service
      const message = yield* session.prompt({
        sessionID,
        prompt: Prompt.make({ text: "Fix the failing tests" }),
        resume: false,
      })

      executionCalls.length = 0
      wakeCalls.length = 0
      yield* session.resume(sessionID)

      expect(yield* session.messages({ sessionID })).toEqual([])
      expect(yield* admitted(message.id)).not.toHaveProperty("promotedSeq")
      expect(executionCalls).toEqual([sessionID])
      expect(wakeCalls).toEqual([])
    }),
  )

  it.effect("records distinct messages when the ID is omitted", () =>
    Effect.gen(function* () {
      yield* setup
      const session = yield* SessionV2.Service
      const input = { sessionID, prompt: Prompt.make({ text: "Fix the failing tests" }), resume: false }

      const first = yield* session.prompt(input)
      const second = yield* session.prompt(input)

      expect(second.id).not.toBe(first.id)
      expect(yield* session.messages({ sessionID })).toEqual([])
      expect(yield* admittedCount).toBe(2)
    }),
  )

  it.effect("returns the original recorded message when the ID is retried", () =>
    Effect.gen(function* () {
      yield* setup
      const session = yield* SessionV2.Service
      const input = {
        sessionID,
        id: messageID,
        prompt: Prompt.make({ text: "Fix the failing tests" }),
        resume: false,
      }

      const first = yield* session.prompt(input)
      const retried = yield* session.prompt(input)

      expect(retried).toEqual(first)
      expect(yield* session.messages({ sessionID })).toEqual([])
      expect(yield* admittedCount).toBe(1)
    }),
  )

  it.effect("applies the durable message transform before exact-retry reconciliation", () =>
    Effect.gen(function* () {
      yield* setup
      const session = yield* SessionV2.Service
      const stored = yield* (yield* SessionStore.Service).get(sessionID)
      let calls = 0
      const input = {
        sessionID,
        id: messageID,
        prompt: Prompt.make({ text: "Transform this prompt" }),
        resume: false,
      }

      const plugin = (yield* SessionPlugin.Service).at(stored!.location)
      yield* plugin.hook.message((event) => {
          calls++
          expect(event.messageID).toBe(messageID)
          event.prompt.text += " [plugin]"
        })
      const first = yield* session.prompt(input)
      const retried = yield* session.prompt(input)

      expect(calls).toBe(2)
      expect(first.prompt.text).toBe("Transform this prompt [plugin]")
      expect(retried).toEqual(first)
      expect(yield* admittedCount).toBe(1)
    }),
  )

  it.effect("includes output format in durable exact-retry identity", () =>
    Effect.gen(function* () {
      yield* setup
      const session = yield* SessionV2.Service
      const prompt = Prompt.make({
        text: "Return one result",
        format: {
          type: "json_schema",
          schema: { type: "object", properties: { result: { type: "string" } }, required: ["result"] },
        },
      })

      const first = yield* session.prompt({ sessionID, id: messageID, prompt, resume: false })
      const retried = yield* session.prompt({ sessionID, id: messageID, prompt, resume: false })
      const conflict = yield* session
        .prompt({
          sessionID,
          id: messageID,
          prompt: Prompt.make({ text: prompt.text, format: { type: "text" } }),
          resume: false,
        })
        .pipe(Effect.flip)

      expect(retried).toEqual(first)
      expect(first.prompt.format).toEqual(prompt.format)
      expect(conflict._tag).toBe("Session.PromptConflictError")
    }),
  )

  it.effect("includes per-prompt system and tool overrides in durable exact-retry identity", () =>
    Effect.gen(function* () {
      yield* setup
      const session = yield* SessionV2.Service
      const prompt = Prompt.make({
        text: "Use request overrides",
        system: "Apply this request-specific instruction.",
        tools: { echo: false, defect: true },
      })

      const first = yield* session.prompt({ sessionID, id: messageID, prompt, resume: false })
      const retried = yield* session.prompt({ sessionID, id: messageID, prompt, resume: false })
      const conflict = yield* session
        .prompt({
          sessionID,
          id: messageID,
          prompt: Prompt.make({ ...prompt, tools: { echo: true, defect: true } }),
          resume: false,
        })
        .pipe(Effect.flip)

      expect(retried).toEqual(first)
      expect(first.prompt).toMatchObject({ system: prompt.system, tools: prompt.tools })
      expect(conflict._tag).toBe("Session.PromptConflictError")
    }),
  )

  it.effect("keeps Claude add-dir context durable, retry-exact, and replaceable by a later attached prompt", () =>
    Effect.gen(function* () {
      yield* setup
      const { db } = yield* Database.Service
      const events = yield* EventV2.Service
      const session = yield* SessionV2.Service
      const prompt = Prompt.make({
        text: "Use the attached project",
        additionalDirectories: ["/external/project"],
        additionalDirectoryInstructions: true,
      })

      const first = yield* session.prompt({ sessionID, id: messageID, prompt, resume: false })
      const retried = yield* session.prompt({ sessionID, id: messageID, prompt, resume: false })
      const conflict = yield* session
        .prompt({
          sessionID,
          id: messageID,
          prompt: Prompt.make({ ...prompt, additionalDirectories: ["/external/other"] }),
          resume: false,
        })
        .pipe(Effect.flip)
      yield* SessionInput.promoteSteers(db, events, sessionID, first.admittedSeq)

      expect(retried).toEqual(first)
      expect(conflict._tag).toBe("Session.PromptConflictError")
      expect(yield* SessionInput.latestAdditionalDirectoryContext(db, sessionID)).toEqual({
        additionalDirectories: ["/external/project"],
        additionalDirectoryInstructions: true,
      })
      expect(yield* session.message({ sessionID, messageID })).toMatchObject({
        type: "user",
        additionalDirectories: ["/external/project"],
        additionalDirectoryInstructions: true,
      })

      const cleared = yield* session.prompt({
        sessionID,
        prompt: Prompt.make({ text: "Continue without add-dir", additionalDirectories: [] }),
        resume: false,
      })
      yield* SessionInput.promoteSteers(db, events, sessionID, cleared.admittedSeq)
      expect(yield* SessionInput.latestAdditionalDirectoryContext(db, sessionID)).toEqual({
        additionalDirectories: [],
        additionalDirectoryInstructions: false,
      })

      yield* session.prompt({
        sessionID,
        prompt: Prompt.make({
          text: "Use queued add-dir later",
          additionalDirectories: ["/external/queued"],
          additionalDirectoryInstructions: true,
        }),
        delivery: "queue",
        resume: false,
      })
      expect(yield* SessionInput.latestAdditionalDirectoryContext(db, sessionID)).toEqual({
        additionalDirectories: [],
        additionalDirectoryInstructions: false,
      })
      expect(yield* SessionInput.promoteNextQueued(db, events, sessionID)).toBe(true)
      expect(yield* SessionInput.latestAdditionalDirectoryContext(db, sessionID)).toEqual({
        additionalDirectories: ["/external/queued"],
        additionalDirectoryInstructions: true,
      })
    }),
  )

  it.effect("wakes execution when an exact prompt retry recovers a committed message", () =>
    Effect.gen(function* () {
      yield* setup
      const session = yield* SessionV2.Service
      const input = {
        sessionID,
        id: messageID,
        prompt: Prompt.make({ text: "Recover committed prompt" }),
        resume: false,
      }
      const first = yield* session.prompt(input)
      wakeCalls.length = 0

      const retried = yield* session.prompt({ ...input, resume: true })

      expect(retried).toEqual(first)
      expect(wakeCalls).toEqual([sessionID])
    }),
  )

  it.effect("rejects reuse of one ID with a different prompt", () =>
    Effect.gen(function* () {
      yield* setup
      const session = yield* SessionV2.Service

      yield* session.prompt({
        sessionID,
        id: messageID,
        prompt: Prompt.make({ text: "Fix the failing tests" }),
      })
      const failure = yield* session
        .prompt({
          sessionID,
          id: messageID,
          prompt: Prompt.make({ text: "Delete the failing tests" }),
          resume: false,
        })
        .pipe(Effect.flip)

      expect(failure._tag).toBe("Session.PromptConflictError")
      expect(yield* session.messages({ sessionID })).toHaveLength(0)
      expect(yield* admittedCount).toBe(1)
    }),
  )

  it.effect("rejects reuse of one ID with a different delivery mode", () =>
    Effect.gen(function* () {
      yield* setup
      const session = yield* SessionV2.Service

      yield* session.prompt({
        id: messageID,
        sessionID,
        prompt: Prompt.make({ text: "Fix the failing tests" }),
        resume: false,
      })
      const failure = yield* session
        .prompt({
          id: messageID,
          sessionID,
          prompt: Prompt.make({ text: "Fix the failing tests" }),
          delivery: "queue",
          resume: false,
        })
        .pipe(Effect.flip)

      expect(failure._tag).toBe("Session.PromptConflictError")
    }),
  )

  it.effect("returns one recorded message to concurrent exact retries", () =>
    Effect.gen(function* () {
      yield* setup
      const session = yield* SessionV2.Service
      const input = {
        sessionID,
        id: messageID,
        prompt: Prompt.make({ text: "Fix the failing tests" }),
        resume: false,
      }

      const messages = yield* Effect.all([session.prompt(input), session.prompt(input)], { concurrency: "unbounded" })

      expect(messages[1]).toEqual(messages[0])
      expect(yield* session.messages({ sessionID })).toEqual([])
      expect(yield* admittedCount).toBe(1)
      expect(yield* eventCount(EventV2.versionedType(SessionEvent.PromptAdmitted.type, 1))).toBe(1)
    }),
  )

  it.effect("promotes one message once under concurrent promotion attempts", () =>
    Effect.gen(function* () {
      yield* setup
      const { db } = yield* Database.Service
      const session = yield* SessionV2.Service
      const events = yield* EventV2.Service
      yield* session.prompt({ id: messageID, sessionID, prompt: Prompt.make({ text: "Promote once" }), resume: false })

      yield* Effect.all(
        [
          SessionInput.promoteSteers(db, events, sessionID, Number.MAX_SAFE_INTEGER),
          SessionInput.promoteSteers(db, events, sessionID, Number.MAX_SAFE_INTEGER),
        ],
        { concurrency: "unbounded" },
      )

      expect(yield* eventCount(EventV2.versionedType(SessionEvent.Prompted.type, 1))).toBe(1)
      expect(yield* admitted(messageID)).toMatchObject({ promotedSeq: 1 })
      expect(yield* session.messages({ sessionID })).toMatchObject([
        { id: messageID, type: "user", text: "Promote once" },
      ])
    }),
  )

  it.effect("promotes steers only through the captured inbox cutoff", () =>
    Effect.gen(function* () {
      yield* setup
      const { db } = yield* Database.Service
      const session = yield* SessionV2.Service
      const events = yield* EventV2.Service
      const first = yield* session.prompt({ sessionID, prompt: Prompt.make({ text: "Before cutoff" }), resume: false })
      const cutoff = first.admittedSeq
      const second = yield* session.prompt({ sessionID, prompt: Prompt.make({ text: "After cutoff" }), resume: false })

      yield* SessionInput.promoteSteers(db, events, sessionID, cutoff)

      expect(yield* admitted(first.id)).toHaveProperty("promotedSeq")
      expect(yield* admitted(second.id)).not.toHaveProperty("promotedSeq")
    }),
  )

  it.effect("reprojects pending inbox input without scheduling execution", () =>
    Effect.gen(function* () {
      yield* setup
      const { db } = yield* Database.Service
      const session = yield* SessionV2.Service
      const events = yield* EventV2.Service
      wakeCalls.length = 0
      yield* session.prompt({
        id: messageID,
        sessionID,
        prompt: Prompt.make({
          text: "Replay pending",
          format: {
            type: "json_schema",
            schema: { type: "object", properties: { ok: { type: "boolean" } }, required: ["ok"] },
          },
        }),
        resume: false,
      })
      const recorded = yield* db
        .select()
        .from(EventTable)
        .where(eq(EventTable.aggregate_id, sessionID))
        .all()
        .pipe(Effect.orDie)

      yield* events.remove(sessionID)
      yield* db.delete(SessionInputTable).where(eq(SessionInputTable.session_id, sessionID)).run().pipe(Effect.orDie)
      yield* db
        .delete(SessionMessageTable)
        .where(eq(SessionMessageTable.session_id, sessionID))
        .run()
        .pipe(Effect.orDie)
      yield* events.replayAll(
        recorded.map((event) => ({
          id: event.id,
          aggregateID: event.aggregate_id,
          seq: event.seq,
          type: event.type,
          data: event.data,
        })),
      )

      expect(yield* admitted(messageID)).toMatchObject({
        id: messageID,
        prompt: { text: "Replay pending", format: { type: "json_schema", schema: { type: "object" } } },
      })
      expect(yield* session.messages({ sessionID })).toEqual([])
      expect(wakeCalls).toEqual([])
    }),
  )

  it.effect("returns an exact retry of a legacy projected prompt", () =>
    Effect.gen(function* () {
      yield* setup
      const session = yield* SessionV2.Service
      const events = yield* EventV2.Service
      const prompt = Prompt.make({ text: "Historical prompt" })
      yield* events.publish(SessionEvent.Prompted, {
        sessionID,
        messageID,
        timestamp: yield* DateTime.now,
        prompt,
        delivery: "steer",
      })

      const retried = yield* session.prompt({ id: messageID, sessionID, prompt, resume: false })

      expect(retried).toMatchObject({ id: messageID, prompt: { text: "Historical prompt" } })
      expect(yield* admitted(messageID)).toHaveProperty("promotedSeq")
    }),
  )

  it.effect("returns an exact retry of a legacy projected queued prompt", () =>
    Effect.gen(function* () {
      yield* setup
      const session = yield* SessionV2.Service
      const events = yield* EventV2.Service
      const prompt = Prompt.make({ text: "Historical queued prompt" })
      yield* events.publish(SessionEvent.Prompted, {
        sessionID,
        messageID,
        timestamp: yield* DateTime.now,
        prompt,
        delivery: "queue",
      })

      const retried = yield* session.prompt({ id: messageID, sessionID, prompt, delivery: "queue", resume: false })

      expect(retried).toMatchObject({ id: messageID, prompt: { text: "Historical queued prompt" } })
      expect(yield* admitted(messageID)).toMatchObject({ delivery: "queue" })
    }),
  )

  it.effect("rejects reuse of one globally unique message ID across sessions", () =>
    Effect.gen(function* () {
      yield* setup
      const { db } = yield* Database.Service
      const session = yield* SessionV2.Service
      const other = SessionV2.ID.make("ses_prompt_other")
      yield* db
        .insert(SessionTable)
        .values({
          id: other,
          project_id: Project.ID.global,
          slug: "other",
          directory: "/project",
          title: "other",
          version: "test",
        })
        .onConflictDoNothing()
        .run()
        .pipe(Effect.orDie)
      const prompt = Prompt.make({ text: "Fix the failing tests" })

      yield* session.prompt({ id: messageID, sessionID, prompt, resume: false })
      const failure = yield* session
        .prompt({ id: messageID, sessionID: other, prompt, resume: false })
        .pipe(Effect.flip)

      expect(failure).toMatchObject({ _tag: "Session.PromptConflictError", sessionID: other, messageID })
    }),
  )

  it.effect("rejects a prompt ID already used by visible Session history", () =>
    Effect.gen(function* () {
      yield* setup
      const session = yield* SessionV2.Service
      const events = yield* EventV2.Service
      yield* events.publish(SessionEvent.Synthetic, {
        sessionID,
        messageID,
        timestamp: yield* DateTime.now,
        text: "Existing history",
      })

      const failure = yield* session
        .prompt({ id: messageID, sessionID, prompt: Prompt.make({ text: "Conflicting prompt" }), resume: false })
        .pipe(Effect.flip)

      expect(failure).toMatchObject({ _tag: "Session.PromptConflictError", sessionID, messageID })
      expect(yield* admitted(messageID)).toBeUndefined()
    }),
  )

  it.effect("starts execution by default after recording the prompt", () =>
    Effect.gen(function* () {
      yield* setup
      const session = yield* SessionV2.Service
      executionCalls.length = 0
      wakeCalls.length = 0

      yield* session.prompt({ sessionID, prompt: Prompt.make({ text: "Run by default" }) })

      expect(executionCalls).toEqual([])
      expect(wakeCalls).toEqual([sessionID])
    }),
  )

  it.effect("starts execution when resume is explicitly true", () =>
    Effect.gen(function* () {
      yield* setup
      const session = yield* SessionV2.Service
      executionCalls.length = 0
      wakeCalls.length = 0

      yield* session.prompt({
        sessionID,
        prompt: Prompt.make({ text: "Run explicitly" }),
        resume: true,
      })

      expect(executionCalls).toEqual([])
      expect(wakeCalls).toEqual([sessionID])
    }),
  )

  it.effect("only records the prompt when resume is false", () =>
    Effect.gen(function* () {
      yield* setup
      const session = yield* SessionV2.Service
      executionCalls.length = 0
      wakeCalls.length = 0

      yield* session.prompt({ sessionID, prompt: Prompt.make({ text: "Do not run" }), resume: false })

      expect(executionCalls).toEqual([])
      expect(wakeCalls).toEqual([])
    }),
  )
})
