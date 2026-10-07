import { expect } from "bun:test"
import { DateTime, Effect, Exit, Layer } from "effect"
import { asc, eq } from "drizzle-orm"
import { Database } from "@stodex-ai/core/database/database"
import { LayerNode } from "@stodex-ai/core/effect/layer-node"
import { AppNodeBuilder } from "@stodex-ai/core/effect/app-node-builder"
import { EventV2 } from "@stodex-ai/core/event"
import { Project } from "@stodex-ai/core/project"
import { EventTable } from "@stodex-ai/core/event/sql"
import { ProjectTable } from "@stodex-ai/core/project/sql"
import { AbsolutePath } from "@stodex-ai/core/schema"
import { SessionSchema } from "@stodex-ai/core/session/schema"
import { SessionEvent } from "@stodex-ai/core/session/event"
import { SessionMessage } from "@stodex-ai/core/session/message"
import { Prompt } from "@stodex-ai/core/session/prompt"
import { SessionProjector } from "@stodex-ai/core/session/projector"
import { SessionInput } from "@stodex-ai/core/session/input"
import { MessageTable, SessionInputTable, SessionMessageTable, SessionTable } from "@stodex-ai/core/session/sql"
import { SessionV1 } from "@stodex-ai/core/v1/session"
import { ModelV2 } from "@stodex-ai/core/model"
import { ProviderV2 } from "@stodex-ai/core/provider"
import { RevertHistory } from "@stodex-ai/core/session/revert-history"
import { SessionStore } from "@stodex-ai/core/session/store"
import { SessionHistory } from "@stodex-ai/core/session/history"
import { testEffect } from "./lib/effect"

const it = testEffect(
  AppNodeBuilder.build(LayerNode.group([Database.node, EventV2.node, SessionProjector.node, SessionStore.node])),
)
const sessionID = SessionSchema.ID.make("ses_shared_revert")
const timestamp = DateTime.makeUnsafe(1000)
const first = SessionMessage.ID.make("msg_z_first")
const second = SessionMessage.ID.make("msg_a_second")
const setup = Effect.gen(function* () {
  const db = (yield* Database.Service).db
  const events = yield* EventV2.Service
  yield* db
    .insert(ProjectTable)
    .values({ id: Project.ID.global, worktree: AbsolutePath.make("/project"), sandboxes: [] })
    .run()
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
    .run()
  for (const id of [first, second])
    yield* events.publish(SessionEvent.Prompted, {
      sessionID,
      messageID: id,
      timestamp,
      prompt: Prompt.make({ text: id }),
      delivery: "steer",
    })
  return { db, events }
})

it.effect(
  "first-user rollback commits on promotion, retains exact retry receipts and leaves later command output",
  () =>
    Effect.gen(function* () {
      const { db, events } = yield* setup
      yield* events.publish(SessionEvent.RevertEvent.Staged, {
        sessionID,
        timestamp,
        revert: {
          messageID: first,
          boundary: "before",
          revision: "first",
          messageIDs: [first, second],
          files: [],
        },
      })
      expect(yield* SessionHistory.load(db, sessionID)).toHaveLength(0)
      const output = SessionMessage.ID.make("msg_local_output")
      yield* events.publish(SessionEvent.Synthetic, { sessionID, timestamp, messageID: output, text: "local command" })
      const next = yield* SessionInput.admit(db, events, {
        id: SessionMessage.ID.make("msg_new"),
        sessionID,
        prompt: Prompt.make({ text: "continue" }),
        delivery: "steer",
        continueRevert: true,
      })
      expect((yield* db.select().from(SessionMessageTable).all()).length).toBe(3)
      expect((yield* db.select().from(SessionTable).get())?.revert?.revision).toBe("first")
      yield* SessionInput.promoteSteers(db, events, sessionID, next.admittedSeq)
      expect(
        (yield* db.select().from(SessionMessageTable).orderBy(asc(SessionMessageTable.seq)).all()).map((row) => row.id),
      ).toEqual([output, next.id])
      expect((yield* db.select().from(SessionTable).get())?.revert).toBeNull()
      const retry = yield* SessionInput.admit(db, events, {
        id: first,
        sessionID,
        prompt: Prompt.make({ text: first }),
        delivery: "steer",
        continueRevert: true,
      })
      expect(retry.promotedSeq).toBeDefined()
      expect(
        SessionInput.equivalent(retry, {
          sessionID,
          prompt: Prompt.make({ text: first }),
          delivery: "steer",
        }),
      ).toBe(true)
      expect(
        SessionInput.equivalent(retry, {
          sessionID,
          prompt: Prompt.make({ text: "different" }),
          delivery: "steer",
        }),
      ).toBe(false)
      expect((yield* db.select().from(SessionInputTable).all()).length).toBe(3)
    }),
)

it.effect("redo clears the staged boundary without removing history or receipts", () =>
  Effect.gen(function* () {
    const { db, events } = yield* setup
    yield* events.publish(SessionEvent.RevertEvent.Staged, {
      sessionID,
      timestamp,
      revert: {
        messageID: second,
        boundary: "before",
        revision: "second",
        messageIDs: [second],
        files: [],
      },
    })
    expect((yield* SessionHistory.load(db, sessionID)).map((message) => message.id)).toEqual([first])
    yield* events.publish(SessionEvent.RevertEvent.Cleared, { sessionID, timestamp })
    expect((yield* SessionHistory.load(db, sessionID)).map((message) => message.id)).toEqual([first, second])
    expect((yield* db.select().from(SessionInputTable).all()).length).toBe(2)
  }),
)

it.effect("mixed legacy/native rollback removes both projections without reviving the legacy mirror", () =>
  Effect.gen(function* () {
    const { db, events } = yield* setup
    const legacy = SessionV1.MessageID.make("msg_legacy_prefix")
    for (const id of [legacy, SessionV1.MessageID.make(first)])
      yield* events.publish(SessionV1.Event.MessageUpdated, {
        sessionID: sessionID,
        info: {
          id,
          sessionID: sessionID,
          role: "user",
          agent: "build",
          model: { providerID: ProviderV2.ID.make("provider"), modelID: ModelV2.ID.make("model") },
          time: { created: 1 },
        },
      })
    const history = yield* RevertHistory.load(db, sessionID)
    expect(history.ids.map(String)).toEqual([legacy, first, second].map(String))
    yield* events.publish(SessionEvent.RevertEvent.Staged, {
      sessionID,
      timestamp,
      revert: {
        messageID: SessionMessage.ID.make(legacy),
        boundary: "before",
        revision: "mixed",
        messageIDs: history.ids,
        files: [],
      },
    })
    yield* events.publish(SessionEvent.RevertEvent.Committed, {
      sessionID,
      timestamp,
      messageID: SessionMessage.ID.make(legacy),
    })
    expect(yield* db.select().from(MessageTable).all()).toHaveLength(0)
    expect(yield* db.select().from(SessionMessageTable).all()).toHaveLength(0)
    expect(yield* db.select().from(SessionInputTable).all()).toHaveLength(2)
    expect(yield* SessionHistory.load(db, sessionID)).toHaveLength(0)
  }),
)

it.effect("maintenance keeps concurrent admission durable and cannot promote before recovery", () =>
  Effect.gen(function* () {
    const { db, events } = yield* setup
    yield* events.publish(SessionEvent.RevertEvent.Prepared, { sessionID, timestamp, preparation: { paths: [] } })
    const pending = yield* SessionInput.admit(db, events, {
      id: SessionMessage.ID.make("msg_wait"),
      sessionID,
      prompt: Prompt.make({ text: "wait for files" }),
      delivery: "queue",
      continueRevert: true,
    })
    const early = yield* SessionInput.promoteNextQueuedInput(db, events, sessionID).pipe(Effect.exit)
    expect(Exit.isFailure(early)).toBe(true)
    expect((yield* SessionInput.find(db, pending.id))?.promotedSeq).toBeUndefined()
    yield* events.publish(SessionEvent.RevertEvent.Recovered, { sessionID, timestamp })
    yield* SessionInput.promoteNextQueuedInput(db, events, sessionID)
    expect((yield* SessionInput.find(db, pending.id))?.promotedSeq).toBeDefined()
    expect((yield* db.select().from(SessionMessageTable).where(eq(SessionMessageTable.id, first)).get())?.id).toBe(
      first,
    )
  }),
)

it.effect("pending admission prevents a new file preparation and queue remains separate from steers", () =>
  Effect.gen(function* () {
    const { db, events } = yield* setup
    const pending = yield* SessionInput.admit(db, events, {
      id: SessionMessage.ID.make("msg_queue"),
      sessionID,
      prompt: Prompt.make({ text: "queued" }),
      delivery: "queue",
      continueRevert: true,
    })
    const prepared = yield* events
      .publish(SessionEvent.RevertEvent.Prepared, { sessionID, timestamp, preparation: { paths: [] } })
      .pipe(Effect.exit)
    expect(Exit.isFailure(prepared)).toBe(true)
    yield* SessionInput.promoteSteers(db, events, sessionID, pending.admittedSeq)
    expect((yield* SessionInput.find(db, pending.id))?.promotedSeq).toBeUndefined()
    yield* SessionInput.promoteNextQueuedInput(db, events, sessionID)
    expect((yield* SessionInput.find(db, pending.id))?.promotedSeq).toBeDefined()
  }),
)

it.effect("upgraded projected prompts retain their original delivery receipt after rollback", () =>
  Effect.gen(function* () {
    const { db, events } = yield* setup
    const historical = SessionMessage.ID.make("msg_historical_queue")
    const prompt = Prompt.make({ text: "historical queued prompt", tools: { bash: false }, system: "keep exact" })
    yield* events.publish(SessionEvent.Prompted, {
      sessionID,
      timestamp,
      messageID: historical,
      prompt,
      delivery: "queue",
    })
    // Old databases predate the durable inbox projection, but still own the original event.
    yield* db.delete(SessionInputTable).where(eq(SessionInputTable.session_id, sessionID)).run()
    yield* events.publish(SessionEvent.RevertEvent.Staged, {
      sessionID,
      timestamp,
      revert: {
        messageID: first,
        boundary: "before",
        revision: "upgrade",
        messageIDs: [first, second, historical],
      },
    })
    yield* events.publish(SessionEvent.RevertEvent.Committed, { sessionID, timestamp, messageID: first })
    const retry = yield* SessionInput.admit(db, events, {
      id: historical,
      sessionID,
      prompt,
      delivery: "queue",
      continueRevert: true,
    })
    expect(retry.promotedSeq).toBeDefined()
    expect(retry.delivery).toBe("queue")
    expect(SessionInput.equivalent(retry, { sessionID, prompt, delivery: "queue" })).toBe(true)
    expect(SessionInput.equivalent(retry, { sessionID, prompt, delivery: "steer" })).toBe(false)
    expect(yield* SessionInput.promoteNextQueuedInput(db, events, sessionID)).toBeUndefined()
    expect(yield* db.select().from(SessionMessageTable).all()).toHaveLength(0)
  }),
)

it.effect(
  "continuation commits upgraded native revert state without a revision using its original after boundary",
  () =>
    Effect.gen(function* () {
      const { db, events } = yield* setup
      yield* events.publish(SessionEvent.RevertEvent.Staged, { sessionID, timestamp, revert: { messageID: first } })
      const next = yield* SessionInput.admit(db, events, {
        id: SessionMessage.ID.make("msg_upgraded_continue"),
        sessionID,
        prompt: Prompt.make({ text: "continue upgraded session" }),
        delivery: "steer",
        continueRevert: true,
      })
      yield* SessionInput.promoteSteers(db, events, sessionID, next.admittedSeq)
      expect(
        (yield* db.select().from(SessionMessageTable).orderBy(asc(SessionMessageTable.seq)).all()).map((row) => row.id),
      ).toEqual([first, next.id])
      expect((yield* db.select().from(SessionTable).get())?.revert).toBeNull()
    }),
)

it.effect("staged history filtering handles tails larger than SQLite's variable limit", () =>
  Effect.gen(function* () {
    const { db, events } = yield* setup
    const ids = [
      first,
      second,
      ...Array.from({ length: 35000 }, (_, index) => SessionMessage.ID.make(`msg_history_${index}`)),
    ]
    yield* events.publish(SessionEvent.RevertEvent.Staged, {
      sessionID,
      timestamp,
      revert: { messageID: first, revision: "large", boundary: "before", messageIDs: ids },
    })
    expect(yield* SessionHistory.load(db, sessionID)).toHaveLength(0)
  }),
)

it.effect("old native and legacy revert reads expose their actual boundary without rewriting stored state", () =>
  Effect.gen(function* () {
    const { db, events } = yield* setup
    const store = yield* SessionStore.Service
    const legacy = SessionV1.MessageID.make("msg_z_legacy_prefix")
    for (const id of [legacy, SessionV1.MessageID.make(first)])
      yield* events.publish(SessionV1.Event.MessageUpdated, {
        sessionID,
        info: {
          id,
          sessionID,
          role: "user",
          agent: "build",
          model: { providerID: ProviderV2.ID.make("provider"), modelID: ModelV2.ID.make("model") },
          time: { created: 1 },
        },
      })
    for (const messageID of [first, SessionMessage.ID.make(legacy)]) {
      const original = { messageID }
      yield* db.update(SessionTable).set({ revert: original }).where(eq(SessionTable.id, sessionID)).run()
      const projected = (yield* store.get(sessionID))?.revert
      expect(projected?.boundary).toBe(messageID === first ? "after" : "before")
      const context = yield* SessionHistory.load(db, sessionID)
      expect(context.some((message) => message.id === second)).toBe(false)
      expect(context.some((message) => message.id === first)).toBe(messageID === first)

      expect(projected?.messageIDs?.map(String)).toEqual(
        (messageID === first ? [second] : [legacy, first, second]).map(String),
      )
      expect((yield* db.select().from(SessionTable).where(eq(SessionTable.id, sessionID)).get())?.revert).toEqual(
        original,
      )
    }
    for (const id of ["prt_a", "prt_b"])
      yield* events.publish(SessionV1.Event.PartUpdated, {
        sessionID,
        time: 1,
        part: { id: SessionV1.PartID.make(id), messageID: legacy, sessionID, type: "text", text: id },
      })
    const partial = { messageID: SessionMessage.ID.make(legacy), partID: "prt_b" }
    yield* db.update(SessionTable).set({ revert: partial }).where(eq(SessionTable.id, sessionID)).run()
    const projected = (yield* store.get(sessionID))?.revert
    expect(projected?.boundary).toBe("before")
    expect(projected?.messageIDs).toEqual([first, second])
    expect(projected?.partIDs).toEqual(["prt_b"])
    const partialContext = JSON.stringify(yield* SessionHistory.load(db, sessionID))
    expect(partialContext).toContain("prt_a")
    expect(partialContext).not.toContain("prt_b")
    expect(partialContext).not.toContain(second)

    expect((yield* db.select().from(SessionTable).where(eq(SessionTable.id, sessionID)).get())?.revert).toEqual(partial)
  }),
)

it.effect("restaging invalidates every staged summary and explicit continuation promotes only the current scope", () =>
  Effect.gen(function* () {
    const { db, events } = yield* setup
    const stage = (revision: string, messageID: SessionMessage.ID, messageIDs: SessionMessage.ID[]) =>
      events.publish(SessionEvent.RevertEvent.Staged, {
        sessionID,
        timestamp,
        revert: { messageID, messageIDs, boundary: "before", revision, restoreFiles: false },
      })
    const summary = (scope: string, id: string) =>
      events.publish(SessionEvent.Compaction.Ended, {
        sessionID,
        messageID: SessionMessage.ID.make(id),
        timestamp,
        reason: "auto",
        text: `summary ${scope}`,
        recent: "",
        revertContext: { sessionID, scope },
      })
    yield* stage("first-stage", second, [second])
    yield* summary("first-stage", "msg_scoped_1")
    yield* summary("first-stage", "msg_scoped_2")
    const notification = SessionMessage.ID.make("msg_scoped_notification")
    yield* events.publish(SessionEvent.Synthetic, {
      sessionID,
      timestamp,
      messageID: notification,
      text: "keep the notification",
    })
    yield* stage("second-stage", first, [first, second])
    expect(yield* RevertHistory.scopedSummaries(db, sessionID)).toHaveLength(0)
    expect((yield* db.select().from(SessionMessageTable).all()).some((row) => row.id === notification)).toBe(true)
    yield* summary("first-stage", "msg_wrong_scope")
    expect((yield* SessionHistory.load(db, sessionID)).some((message) => message.type === "compaction")).toBe(false)
    yield* summary("second-stage", "msg_current_scope")
    yield* events.publish(SessionEvent.RevertEvent.Prepared, { sessionID, timestamp, preparation: { paths: [] } })
    yield* events.publish(SessionEvent.RevertEvent.Recovered, { sessionID, timestamp })
    expect((yield* SessionHistory.load(db, sessionID)).find((message) => message.type === "compaction")?.id).toBe(
      SessionMessage.ID.make("msg_current_scope"),
    )
    const next = yield* SessionInput.admit(db, events, {
      id: SessionMessage.ID.make("msg_scoped_continue"),
      sessionID,
      prompt: Prompt.make({ text: "continue selected history" }),
      delivery: "steer",
      continueRevert: true,
    })
    yield* SessionInput.promoteSteers(db, events, sessionID, next.admittedSeq)
    const rows = yield* db.select().from(SessionMessageTable).all()
    expect(rows.some((row) => row.id === "msg_wrong_scope")).toBe(false)
    expect(rows.find((row) => row.id === "msg_current_scope")?.data.metadata?.revertContext).toBeUndefined()
    expect(rows.some((row) => row.id === notification)).toBe(true)
    expect((yield* SessionHistory.load(db, sessionID)).some((message) => message.id === "msg_current_scope")).toBe(true)
    expect((yield* db.select().from(SessionTable).get())?.revert).toBeNull()
  }),
)

for (const imported of [false, true])
  it.effect(
    `old ${imported ? "imported" : "durable"} revert freezes the original tail before notifications and preserves scoped summaries on commit`,
    () =>
      Effect.gen(function* () {
        const { db, events } = yield* setup
        const original = { messageID: first }
        if (imported)
          yield* db.update(SessionTable).set({ revert: original }).where(eq(SessionTable.id, sessionID)).run()
        else {
          yield* events.publish(SessionEvent.RevertEvent.Staged, { sessionID, timestamp, revert: original })
          // Reproduce a database written before frozen-tail projections existed.
          yield* db.update(SessionTable).set({ revert: original }).where(eq(SessionTable.id, sessionID)).run()
        }
        const notice = yield* SessionInput.admit(db, events, {
          id: SessionMessage.ID.make("msg_old_notice"),
          sessionID,
          prompt: Prompt.make({ text: "notification" }),
          delivery: "steer",
        })
        yield* SessionInput.promoteSteers(db, events, sessionID, notice.admittedSeq)
        const scope = RevertHistory.summaryScope(original)!
        const summaryID = SessionMessage.ID.make("msg_old_summary")
        yield* events.publish(SessionEvent.Compaction.Ended, {
          sessionID,
          timestamp,
          messageID: summaryID,
          reason: "auto",
          text: "temporary summary",
          recent: "",
          revertContext: { sessionID, scope },
        })
        const projected = yield* RevertHistory.project(
          db,
          sessionID,
          (yield* db.select().from(SessionTable).get())!.revert,
        )
        expect(projected?.messageIDs).toEqual([second])
        // Legacy title updates persist the GET projection, including its normalized boundary.
        yield* events.publish(SessionV1.Event.Updated, {
          sessionID,
          info: {
            id: sessionID,
            slug: "test",
            projectID: Project.ID.global,
            directory: "/project",
            title: "renamed",
            version: "test",
            time: { created: 1, updated: 1000 },
            revert: {
              ...projected!,
              messageID: SessionV1.MessageID.make(first),
              partID: projected?.partID ? SessionV1.PartID.make(projected.partID) : undefined,
            },
          },
        })
        expect(RevertHistory.summaryScope((yield* db.select().from(SessionTable).get())?.revert)).toBe(scope)
        expect((yield* SessionHistory.load(db, sessionID)).some((message) => message.id === summaryID)).toBe(true)
        yield* events.publish(SessionEvent.RevertEvent.Committed, { sessionID, timestamp, messageID: first })
        const rows = yield* db.select().from(SessionMessageTable).all()
        expect(rows.map((row) => row.id)).toContain(notice.id)
        expect(rows.map((row) => row.id)).toContain(summaryID)
        expect(rows.map((row) => row.id)).not.toContain(second)
        expect(rows.find((row) => row.id === summaryID)?.data.metadata?.revertContext).toBeUndefined()
      }),
  )

it.effect("serialized staged compaction events replay into a fresh database and redo restores the full context", () =>
  Effect.gen(function* () {
    const { db, events } = yield* setup
    const project = (yield* db.select().from(ProjectTable).get())!
    const session = (yield* db.select().from(SessionTable).get())!
    yield* events.publish(SessionEvent.RevertEvent.Staged, {
      sessionID,
      timestamp,
      revert: { messageID: second, boundary: "before", revision: "serialized", messageIDs: [second] },
    })
    yield* events.publish(SessionEvent.Compaction.Ended, {
      sessionID,
      timestamp,
      messageID: SessionMessage.ID.make("msg_serialized_summary"),
      reason: "auto",
      text: "staged view",
      recent: "",
      revertContext: { sessionID, scope: "serialized" },
    })
    yield* events.publish(SessionEvent.Synthetic, {
      sessionID,
      timestamp,
      messageID: SessionMessage.ID.make("msg_serialized_notice"),
      text: "notification survives redo",
    })
    const recorded = yield* db
      .select()
      .from(EventTable)
      .where(eq(EventTable.aggregate_id, sessionID))
      .orderBy(asc(EventTable.seq))
      .all()
    // JSON round trip exactly the durable wire data; event.metadata is intentionally unavailable.
    const serialized = JSON.stringify(
      recorded.map((event) => ({
        id: event.id,
        aggregateID: event.aggregate_id,
        seq: event.seq,
        type: event.type,
        data: event.data,
      })),
    )
    yield* Effect.gen(function* () {
      const target = yield* Database.Service
      const replay = yield* EventV2.Service
      yield* target.db.insert(ProjectTable).values(project).run()
      yield* target.db.insert(SessionTable).values(session).run()
      const wire: Parameters<typeof replay.replayAll>[0] = JSON.parse(serialized)
      yield* replay.replayAll(wire)
      expect((yield* SessionHistory.load(target.db, sessionID))[0]?.type).toBe("compaction")
      expect(yield* RevertHistory.scopedSummaries(target.db, sessionID)).toHaveLength(1)
      yield* replay.publish(SessionEvent.RevertEvent.Cleared, { sessionID, timestamp })
      const context = yield* SessionHistory.load(target.db, sessionID)
      expect(context.map((message) => message.id)).toEqual([
        first,
        second,
        SessionMessage.ID.make("msg_serialized_notice"),
      ])
      expect(context.some((message) => message.type === "compaction")).toBe(false)
    }).pipe(
      Effect.provide(
        Layer.fresh(
          AppNodeBuilder.build(LayerNode.group([Database.node, EventV2.node, SessionProjector.node]), [
            [Database.node, Database.layerFromPath(":memory:")],
          ]),
        ),
      ),
    )
  }),
)

it.effect(
  "legacy durable revert uses its original transition sequence even when later updates share the same timestamp",
  () =>
    Effect.gen(function* () {
      const { db, events } = yield* setup
      const legacy = SessionV1.MessageID.make("msg_legacy_stage_target")
      const late = SessionV1.MessageID.make("msg_legacy_after_stage")
      const message = (id: SessionV1.MessageID) =>
        events.publish(SessionV1.Event.MessageUpdated, {
          sessionID,
          info: {
            id,
            sessionID,
            role: "user",
            agent: "build",
            model: { providerID: ProviderV2.ID.make("provider"), modelID: ModelV2.ID.make("model") },
            time: { created: 1000 },
          },
        })
      yield* message(legacy)
      const info = {
        id: sessionID,
        slug: "test",
        projectID: Project.ID.global,
        directory: "/project",
        title: "original",
        version: "test",
        time: { created: 1, updated: 1000 },
        revert: { messageID: legacy },
      }
      yield* events.publish(SessionV1.Event.Updated, { sessionID, info })
      yield* message(late)
      yield* events.publish(SessionV1.Event.Updated, { sessionID, info: { ...info, title: "renamed" } })
      const projected = yield* RevertHistory.project(
        db,
        sessionID,
        (yield* db.select().from(SessionTable).get())!.revert,
      )
      expect(projected?.messageIDs?.map(String)).toEqual([legacy, first, second].map(String))
      expect((yield* SessionHistory.load(db, sessionID)).some((message) => String(message.id) === late)).toBe(true)
      yield* events.publish(SessionEvent.RevertEvent.Committed, {
        sessionID,
        timestamp,
        messageID: SessionMessage.ID.make(legacy),
      })
      expect((yield* db.select().from(MessageTable).all()).map((message) => String(message.id))).toEqual([late])
    }),
)

it.effect("replaying repeated old stages freezes the newly selected visible tail rather than the previous stage", () =>
  Effect.gen(function* () {
    const { db, events } = yield* setup
    const revert = { messageID: first }
    yield* events.publish(SessionEvent.RevertEvent.Staged, { sessionID, timestamp, revert })
    const notice = SessionMessage.ID.make("msg_between_old_stages")
    yield* events.publish(SessionEvent.Synthetic, { sessionID, timestamp, messageID: notice, text: "notification" })
    expect((yield* RevertHistory.project(db, sessionID, revert))?.messageIDs).toEqual([second])
    yield* events.publish(SessionEvent.RevertEvent.Staged, { sessionID, timestamp, revert })
    expect((yield* RevertHistory.project(db, sessionID, revert))?.messageIDs).toEqual([second, notice])
  }),
)

for (const complete of [false, true])
  it.effect(
    `live continuation markers match the GET projection of ${complete ? "complete" : "partial"} old revert state`,
    () =>
      Effect.gen(function* () {
        const { db, events } = yield* setup
        const store = yield* SessionStore.Service
        yield* db
          .update(SessionTable)
          .set({
            revert: { messageID: first, ...(complete ? { boundary: "after" as const, messageIDs: [second] } : {}) },
          })
          .where(eq(SessionTable.id, sessionID))
          .run()
        const loaded = yield* store.get(sessionID)
        expect(loaded?.revert?.revision).toBeDefined()
        const next = yield* SessionInput.admit(db, events, {
          id: SessionMessage.ID.make("msg_old_live_continue"),
          sessionID,
          prompt: Prompt.make({ text: "continue after undo" }),
          delivery: "steer",
          continueRevert: true,
        })
        yield* SessionInput.promoteSteers(db, events, sessionID, next.admittedSeq)
        const recorded = yield* db.select().from(EventTable).where(eq(EventTable.aggregate_id, sessionID)).all()
        const promoted = recorded.find(
          (event) => event.type === "session.next.prompted.1" && event.data.messageID === next.id,
        )
        expect(promoted?.data.revertRevision).toBe(loaded?.revert?.revision)
        expect((yield* store.get(sessionID))?.revert).toBeUndefined()
        expect((yield* SessionHistory.load(db, sessionID)).map((message) => message.id)).toEqual([first, next.id])
      }),
  )

it.effect("historical empty continuation markers only commit a raw state without a modern revision", () =>
  Effect.gen(function* () {
    const { db, events } = yield* setup
    yield* events.publish(SessionEvent.RevertEvent.Staged, {
      sessionID,
      timestamp,
      revert: { messageID: first, boundary: "after", messageIDs: [second], revision: "modern-revision" },
    })
    for (const revertRevision of ["", "other-revision"]) {
      const result = yield* events
        .publish(SessionEvent.Prompted, {
          sessionID,
          timestamp,
          messageID: SessionMessage.ID.make("msg_stale_marker"),
          prompt: Prompt.make({ text: "stale" }),
          delivery: "steer",
          revertRevision,
        })
        .pipe(Effect.exit)
      expect(Exit.isFailure(result)).toBe(true)
      expect((yield* db.select().from(SessionTable).get())?.revert?.revision).toBe("modern-revision")
      expect((yield* db.select().from(SessionMessageTable).all()).map((row) => row.id)).toEqual([first, second])
    }
    yield* db
      .update(SessionTable)
      .set({ revert: { messageID: first } })
      .where(eq(SessionTable.id, sessionID))
      .run()
    const next = SessionMessage.ID.make("msg_historical_empty_continue")
    yield* events.publish(SessionEvent.Prompted, {
      sessionID,
      timestamp,
      messageID: next,
      prompt: Prompt.make({ text: "historical continuation" }),
      delivery: "steer",
      revertRevision: "",
    })
    expect((yield* db.select().from(SessionTable).get())?.revert).toBeNull()
    expect((yield* SessionHistory.load(db, sessionID)).map((message) => message.id)).toEqual([first, next])
  }),
)
