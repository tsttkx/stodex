import { describe, expect } from "bun:test"
import { DateTime, Effect, Layer, Schema } from "effect"
import { Database } from "@stodex-ai/core/database/database"
import { AppNodeBuilder } from "@stodex-ai/core/effect/app-node-builder"
import { LayerNode } from "@stodex-ai/core/effect/layer-node"
import { EventV2 } from "@stodex-ai/core/event"
import { Location } from "@stodex-ai/core/location"
import { ProjectV2 } from "@stodex-ai/core/project"
import { ProjectTable } from "@stodex-ai/core/project/sql"
import { AbsolutePath } from "@stodex-ai/core/schema"
import { SessionV2 } from "@stodex-ai/core/session"
import { SessionExecution } from "@stodex-ai/core/session/execution"
import { SessionProjector } from "@stodex-ai/core/session/projector"
import { SessionStore } from "@stodex-ai/core/session/store"
import { SessionTable } from "@stodex-ai/core/session/sql"
import { SessionEvent } from "@stodex-ai/core/session/event"
import { SessionMessage } from "@stodex-ai/core/session/message"
import { SessionHistory } from "@stodex-ai/core/session/history"
import { LegacySessionHistory } from "@stodex-ai/core/session/legacy-history"
import { SessionV1 } from "@stodex-ai/core/v1/session"
import { ModelV2 } from "@stodex-ai/core/model"
import { ProviderV2 } from "@stodex-ai/core/provider"
import { testEffect } from "./lib/effect"

const projects = Layer.succeed(
  ProjectV2.Service,
  ProjectV2.Service.of({
    resolve: (directory) => Effect.succeed({ id: ProjectV2.ID.global, directory }),
    directories: () => Effect.succeed([]),
    commit: () => Effect.void,
  }),
)
const it = testEffect(
  AppNodeBuilder.build(
    LayerNode.group([Database.node, EventV2.node, SessionProjector.node, SessionStore.node, SessionV2.node]),
    [
      [ProjectV2.node, projects],
      [SessionExecution.node, SessionExecution.noopLayer],
    ],
  ),
)
const location = Location.Ref.make({ directory: AbsolutePath.make("/project") })

const seedLegacy = Effect.fnUntraced(function* (sessionID: SessionV2.ID, assistant = false) {
  const events = yield* EventV2.Service
  const messageID = SessionV1.MessageID.ascending()
  const bundle = Schema.decodeUnknownSync(SessionV1.WithParts)({
    info: assistant ? {
      id: messageID, sessionID, role: "assistant", parentID: "msg_parent", agent: "general", mode: "general",
      modelID: "model", providerID: "test", path: { cwd: "/project", root: "/project" },
      cost: 1, tokens: { input: 10, output: 20, reasoning: 2, cache: { read: 3, write: 4 } },
      time: { created: 2, completed: 3 }, finish: "tool-calls",
    } : {
      id: messageID, sessionID, role: "user", agent: "general", model: { providerID: "test", modelID: "model" }, time: { created: 1 },
    },
    parts: [
      { id: SessionV1.PartID.ascending(), messageID, sessionID, type: "text", text: "LEGACY_HISTORY" },
      ...(assistant ? [
        { id: SessionV1.PartID.ascending(), messageID, sessionID, type: "reasoning", text: "prior reasoning", time: { start: 2, end: 3 } },
        ...["pending", "running", "completed", "error"].map((status) => ({
          id: SessionV1.PartID.ascending(), messageID, sessionID, type: "tool", tool: "read", callID: `call_${status}`,
          state: status === "pending" ? { status, input: {}, raw: "{}" }
            : status === "running" ? { status, input: { path: "input.txt" }, time: { start: 2 } }
            : status === "error" ? { status, input: { path: "input.txt" }, time: { start: 2, end: 3 }, error: "OLD_FAILURE" }
            : { status, input: { path: "input.txt" }, time: { start: 2, end: 3 }, title: "read", output: "OLD_TOOL_OUTPUT", metadata: {} },
        })),
      ] : [{ id: SessionV1.PartID.ascending(), messageID, sessionID, type: "file", mime: "image/png", filename: "image.png", url: "data:image/png;base64,YQ==" }]),
    ],
  }) as SessionV1.WithParts
  yield* events.publish(SessionV1.Event.MessageUpdated, { sessionID, info: bundle.info })
  for (const part of bundle.parts) yield* events.publish(SessionV1.Event.PartUpdated, { sessionID, part, time: 1 })
  return messageID
})

const GapEvent = EventV2.define({
  type: "test.session.history.gap",
  durable: { aggregate: "sessionID", version: 1 },
  schema: { sessionID: SessionV2.ID, value: Schema.String },
})

describe("SessionV2.history", () => {
  it.effect("observes the last visible assistant across legacy history, native turns, undo and compaction", () =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      const sessions = yield* SessionV2.Service
      const events = yield* EventV2.Service
      const sessionID = (yield* sessions.create({ location })).id
      const check = Effect.fnUntraced(function* (expected: boolean) {
        const context = yield* sessions.context(sessionID)
        expect(context.findLast((message) => message.type === "assistant")?.finish === "tool-calls").toBe(expected)
        expect(yield* SessionHistory.awaitingToolResults(database.db, sessionID)).toBe(expected)
      })
      yield* check(false)
      yield* seedLegacy(sessionID, true)
      yield* check(true)
      const assistantMessageID = SessionMessage.ID.create()
      const timestamp = yield* DateTime.now
      yield* events.publish(SessionEvent.Step.Started, {
        sessionID, assistantMessageID, timestamp, agent: "general",
        model: { id: ModelV2.ID.make("model"), providerID: ProviderV2.ID.make("test") },
      })
      yield* check(false)
      yield* events.publish(SessionEvent.Step.Ended, {
        sessionID, assistantMessageID, timestamp, finish: "stop", cost: 0,
        tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
      })
      yield* events.publish(SessionEvent.RevertEvent.Staged, { sessionID, timestamp,
        revert: { messageID: assistantMessageID, messageIDs: [assistantMessageID], boundary: "before", revision: "undo", restoreFiles: false },
      })
      yield* check(true)
      yield* events.publish(SessionEvent.RevertEvent.Cleared, { sessionID, timestamp })
      yield* check(false)
      yield* events.publish(SessionEvent.Compaction.Ended, { sessionID, timestamp,
        messageID: SessionMessage.ID.create(), reason: "manual", text: "compacted", recent: "",
      })
      yield* check(false)
    }),
  )

  it.effect("preserves legacy attachments, reasoning and tool states in mixed context without rewriting storage", () =>
    Effect.gen(function* () {
      const session = yield* SessionV2.Service
      const database = yield* Database.Service
      const events = yield* EventV2.Service
      const created = yield* session.create({ location })
      yield* seedLegacy(created.id)
      yield* seedLegacy(created.id, true)
      const before = yield* LegacySessionHistory.load(database.db, created.id)
      yield* events.publish(SessionEvent.Synthetic, {
        sessionID: created.id, messageID: SessionMessage.ID.create(), timestamp: DateTime.makeUnsafe(4), text: "/lm",
        metadata: { modelVisible: false, memoryCommandOutput: true },
      })
      const context = yield* session.context(created.id)
      expect(context.map((message) => message.type)).toEqual(["user", "assistant", "synthetic"])
      expect(context[0]).toMatchObject({ files: [{ mime: "image/png", name: "image.png" }] })
      expect(context[1]).toMatchObject({ tokens: { output: 20 }, content: [
        { type: "text", text: "LEGACY_HISTORY" }, { type: "reasoning", text: "prior reasoning" },
        { type: "tool", state: { status: "pending" } }, { type: "tool", state: { status: "running" } },
        { type: "tool", state: { status: "completed", content: [{ text: "OLD_TOOL_OUTPUT" }] } },
        { type: "tool", state: { status: "error", error: { message: "OLD_FAILURE" } } },
      ] })
      expect(yield* LegacySessionHistory.load(database.db, created.id)).toEqual(before)
      expect(yield* session.messages({ sessionID: created.id })).toHaveLength(1)
      const entries = yield* SessionHistory.entriesForRunner(database.db, created.id, 0)
      expect(entries.map((entry) => entry.message)).toEqual(context)
      expect(entries.slice(0, 2).every((entry) => entry.seq < 0)).toBe(true)
    }),
  )

  it.effect("canonical history overrides a duplicated legacy notification", () => Effect.gen(function* () {
    const session = yield* SessionV2.Service
    const events = yield* EventV2.Service
    const created = yield* session.create({ location })
    const id = yield* seedLegacy(created.id)
    yield* events.publish(SessionEvent.Synthetic, {
      sessionID: created.id, messageID: SessionMessage.ID.make(id), timestamp: DateTime.makeUnsafe(2), text: "CANONICAL_NOTICE",
    })
    expect(yield* session.context(created.id)).toMatchObject([{ type: "synthetic", text: "CANONICAL_NOTICE" }])
  }))

  it.effect("V2 compaction replaces the legacy context prefix", () => Effect.gen(function* () {
    const session = yield* SessionV2.Service
    const database = yield* Database.Service
    const events = yield* EventV2.Service
    const created = yield* session.create({ location })
    yield* seedLegacy(created.id)
    yield* events.publish(SessionEvent.Compaction.Ended, {
      sessionID: created.id, messageID: SessionMessage.ID.create(), timestamp: DateTime.makeUnsafe(3),
      reason: "manual", text: "COMPACTED_LEGACY_HISTORY", recent: "",
    })
    expect(yield* session.context(created.id)).toMatchObject([{ type: "compaction", summary: "COMPACTED_LEGACY_HISTORY" }])
    expect(yield* SessionHistory.entriesForRunner(database.db, created.id, 0)).toHaveLength(1)
    expect(yield* LegacySessionHistory.load(database.db, created.id)).toHaveLength(1)
  }))

  it.effect("returns an exhausted page for a migrated Session with no event sequence", () =>
    Effect.gen(function* () {
      const db = (yield* Database.Service).db
      const session = yield* SessionV2.Service
      const sessionID = SessionV2.ID.make("ses_empty_history")
      yield* db
        .insert(ProjectTable)
        .values({ id: ProjectV2.ID.global, worktree: AbsolutePath.make("/project"), sandboxes: [] })
        .onConflictDoNothing()
        .run()
      yield* db
        .insert(SessionTable)
        .values({
          id: sessionID,
          project_id: ProjectV2.ID.global,
          slug: "empty-history",
          directory: "/project",
          title: "Empty history",
          version: "test",
        })
        .run()

      const first = yield* session.history({ sessionID, limit: 10 })

      expect(first).toEqual({ events: [], hasMore: false })
    }),
  )

  it.effect("treats after as an exclusive aggregate sequence", () =>
    Effect.gen(function* () {
      const session = yield* SessionV2.Service
      const created = yield* session.create({ location })
      yield* session.switchAgent({ sessionID: created.id, agent: "one" })
      yield* session.switchAgent({ sessionID: created.id, agent: "two" })

      const page = yield* session.history({ sessionID: created.id, after: 1, limit: 10 })

      expect(page.events.map((event) => event.durable?.seq)).toEqual([2])
      expect(page.hasMore).toBe(false)
    }),
  )

  it.effect("paginates public events in aggregate order across filtered gaps without duplicates", () =>
    Effect.gen(function* () {
      const session = yield* SessionV2.Service
      const events = yield* EventV2.Service
      const created = yield* session.create({ location })
      yield* session.switchAgent({ sessionID: created.id, agent: "one" })
      yield* events.publish(GapEvent, { sessionID: created.id, value: "filtered" })
      yield* session.switchAgent({ sessionID: created.id, agent: "two" })
      yield* session.switchAgent({ sessionID: created.id, agent: "three" })

      const first = yield* session.history({ sessionID: created.id, limit: 2 })
      const after = first.events.at(-1)?.durable?.seq
      const second = yield* session.history({
        sessionID: created.id,
        after,
        limit: 2,
      })
      const sequence = [...first.events, ...second.events].map((event) => event.durable?.seq)

      expect(first.hasMore).toBe(true)
      expect(second.hasMore).toBe(false)
      expect(sequence).toEqual([1, 3, 4])
      expect(new Set(sequence).size).toBe(sequence.length)
    }),
  )

  it.effect("includes events committed between pages", () =>
    Effect.gen(function* () {
      const session = yield* SessionV2.Service
      const created = yield* session.create({ location })
      yield* session.switchAgent({ sessionID: created.id, agent: "one" })
      yield* session.switchAgent({ sessionID: created.id, agent: "two" })

      const first = yield* session.history({ sessionID: created.id, limit: 1 })
      yield* session.switchAgent({ sessionID: created.id, agent: "later" })
      const second = yield* session.history({
        sessionID: created.id,
        after: first.events.at(-1)?.durable?.seq,
        limit: 10,
      })

      expect(first.hasMore).toBe(true)
      expect([...first.events, ...second.events].map((event) => event.durable?.seq)).toEqual([1, 2, 3])
      expect(second.hasMore).toBe(false)
    }),
  )

  it.effect("reports exhaustion for exact-limit and limit-plus-one pages", () =>
    Effect.gen(function* () {
      const session = yield* SessionV2.Service
      const created = yield* session.create({ location })
      yield* session.switchAgent({ sessionID: created.id, agent: "one" })
      yield* session.switchAgent({ sessionID: created.id, agent: "two" })

      const exact = yield* session.history({ sessionID: created.id, limit: 2 })
      const oneMore = yield* session.history({ sessionID: created.id, limit: 1 })
      const exhausted = yield* session.history({
        sessionID: created.id,
        after: oneMore.events.at(-1)?.durable?.seq,
        limit: 1,
      })

      expect(exact.events).toHaveLength(2)
      expect(exact.hasMore).toBe(false)
      expect(oneMore.events).toHaveLength(1)
      expect(oneMore.hasMore).toBe(true)
      expect(exhausted.events).toHaveLength(1)
      expect(exhausted.hasMore).toBe(false)
    }),
  )

  it.effect("fails with NotFoundError for a missing Session", () =>
    Effect.gen(function* () {
      const session = yield* SessionV2.Service
      const error = yield* session.history({ sessionID: SessionV2.ID.make("ses_missing"), limit: 10 }).pipe(Effect.flip)

      expect(error._tag).toBe("Session.NotFoundError")
    }),
  )
})
