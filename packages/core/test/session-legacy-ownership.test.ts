import { expect } from "bun:test"
import { Effect, Exit, Schema } from "effect"
import { eq } from "drizzle-orm"
import { Database } from "@opencode-ai/core/database/database"
import { AppNodeBuilder } from "@opencode-ai/core/effect/app-node-builder"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { EventV2 } from "@opencode-ai/core/event"
import { EventSequenceTable, EventTable } from "@opencode-ai/core/event/sql"
import { Project } from "@opencode-ai/core/project"
import { ProjectTable } from "@opencode-ai/core/project/sql"
import { AbsolutePath } from "@opencode-ai/core/schema"
import { SessionV2 } from "@opencode-ai/core/session"
import { SessionProjector } from "@opencode-ai/core/session/projector"
import { MessageTable, PartTable, SessionTable } from "@opencode-ai/core/session/sql"
import { SessionV1 } from "@opencode-ai/core/v1/session"
import { testEffect } from "./lib/effect"

const it = testEffect(AppNodeBuilder.build(LayerNode.group([Database.node, EventV2.node, SessionProjector.node])))

const seed = Effect.gen(function* () {
  const database = yield* Database.Service
  const events = yield* EventV2.Service
  const owner = SessionV2.ID.make("ses_legacy_owner")
  const foreign = SessionV2.ID.make("ses_legacy_foreign")
  yield* database.db
    .insert(ProjectTable)
    .values({ id: Project.ID.global, worktree: AbsolutePath.make("/project"), sandboxes: [] })
    .run()
  yield* database.db
    .insert(SessionTable)
    .values(
      [owner, foreign].map((id) => ({
        id,
        project_id: Project.ID.global,
        slug: id,
        directory: "/project",
        title: id,
        version: "test",
      })),
    )
    .run()
  const info = Schema.decodeUnknownSync(SessionV1.Info)({
    id: "msg_legacy_owner",
    sessionID: owner,
    role: "user",
    agent: "general",
    model: { providerID: "test", modelID: "model" },
    time: { created: 1 },
  })
  const sibling = { ...info, id: SessionV1.MessageID.make("msg_legacy_sibling") }
  const part = Schema.decodeUnknownSync(SessionV1.Part)({
    id: "prt_legacy_owner",
    messageID: info.id,
    sessionID: owner,
    type: "step-finish",
    reason: "stop",
    cost: 2,
    tokens: { input: 10, output: 20, reasoning: 3, cache: { read: 4, write: 5 } },
  })
  yield* events.publish(SessionV1.Event.MessageUpdated, { sessionID: owner, info })
  yield* events.publish(SessionV1.Event.MessageUpdated, { sessionID: owner, info: sibling })
  yield* events.publish(SessionV1.Event.PartUpdated, { sessionID: owner, part, time: 1 })
  return { owner, foreign, info, sibling, part }
})

for (const change of [
  "message-session",
  "message-aggregate",
  "part-session",
  "part-message",
  "part-aggregate",
  "new-part-parent",
] as const) {
  it.effect(`legacy projection rejects ${change} mismatch without changing transcript, usage or events`, () =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      const events = yield* EventV2.Service
      const fixture = yield* seed
      const before = {
        messages: yield* database.db.select().from(MessageTable).all(),
        parts: yield* database.db.select().from(PartTable).all(),
        sessions: yield* database.db.select().from(SessionTable).all(),
        events: yield* database.db.select().from(EventTable).all(),
        sequences: yield* database.db.select().from(EventSequenceTable).all(),
      }
      const result = yield* (
        change.startsWith("message")
          ? events
              .publish(SessionV1.Event.MessageUpdated, {
                sessionID: fixture.foreign,
                info: {
                  ...fixture.info,
                  sessionID: change === "message-session" ? fixture.foreign : fixture.owner,
                  agent: "modified",
                },
              })
              .pipe(Effect.asVoid)
          : events
              .publish(SessionV1.Event.PartUpdated, {
                sessionID: change === "part-message" ? fixture.owner : fixture.foreign,
                part: {
                  ...fixture.part,
                  id: change === "new-part-parent" ? SessionV1.PartID.make("prt_foreign_parent") : fixture.part.id,
                  sessionID: change === "part-aggregate" || change === "part-message" ? fixture.owner : fixture.foreign,
                  messageID: change === "part-message" ? fixture.sibling.id : fixture.info.id,
                },
                time: 2,
              })
              .pipe(Effect.asVoid)
      ).pipe(Effect.exit)
      expect({
        accepted: Exit.isSuccess(result),
        messages: yield* database.db.select().from(MessageTable).all(),
        parts: yield* database.db.select().from(PartTable).all(),
        sessions: yield* database.db.select().from(SessionTable).all(),
        events: yield* database.db.select().from(EventTable).all(),
        sequences: yield* database.db.select().from(EventSequenceTable).all(),
      }).toEqual({ accepted: false, ...before })
    }),
  )
}

it.effect("deleting with a foreign message leaves part usage intact; owner deletion removes it once", () =>
  Effect.gen(function* () {
    const database = yield* Database.Service
    const events = yield* EventV2.Service
    const fixture = yield* seed
    yield* events.publish(SessionV1.Event.PartRemoved, {
      sessionID: fixture.owner,
      messageID: fixture.sibling.id,
      partID: fixture.part.id,
    })
    expect(yield* database.db.select().from(PartTable).all()).toHaveLength(1)
    expect(
      yield* database.db
        .select({ cost: SessionTable.cost, input: SessionTable.tokens_input })
        .from(SessionTable)
        .where(eq(SessionTable.id, fixture.owner))
        .get(),
    ).toEqual({ cost: 2, input: 10 })
    for (const attempt of [1, 2]) {
      yield* events.publish(SessionV1.Event.PartRemoved, {
        sessionID: fixture.owner,
        messageID: fixture.info.id,
        partID: fixture.part.id,
      })
      expect(yield* database.db.select().from(PartTable).all(), `delete attempt ${attempt}`).toEqual([])
      expect(
        yield* database.db
          .select({ cost: SessionTable.cost, input: SessionTable.tokens_input })
          .from(SessionTable)
          .where(eq(SessionTable.id, fixture.owner))
          .get(),
      ).toEqual({ cost: 0, input: 0 })
    }
  }),
)

it.effect("same-owner updates retain identity and apply only the usage difference", () =>
  Effect.gen(function* () {
    const database = yield* Database.Service
    const events = yield* EventV2.Service
    const fixture = yield* seed
    yield* events.publish(SessionV1.Event.MessageUpdated, {
      sessionID: fixture.owner,
      info: { ...fixture.info, agent: "updated" },
    })
    expect(
      (yield* database.db.select().from(MessageTable).where(eq(MessageTable.id, fixture.info.id)).get())?.data.agent,
    ).toBe("updated")
    if (fixture.part.type !== "step-finish") throw new Error("Expected usage fixture")
    const part = { ...fixture.part, cost: 3, tokens: { ...fixture.part.tokens, input: 15 } }
    for (const time of [2, 3]) {
      yield* events.publish(SessionV1.Event.PartUpdated, { sessionID: fixture.owner, part, time })
      expect(yield* database.db.select().from(PartTable).all()).toHaveLength(1)
      expect(
        yield* database.db
          .select({ cost: SessionTable.cost, input: SessionTable.tokens_input })
          .from(SessionTable)
          .where(eq(SessionTable.id, fixture.owner))
          .get(),
      ).toEqual({ cost: 3, input: 15 })
    }
  }),
)
