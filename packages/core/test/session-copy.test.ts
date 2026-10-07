import { expect, test } from "bun:test"
import path from "node:path"
import { DateTime, Deferred, Effect, Fiber, Schema } from "effect"
import { AppNodeBuilder } from "../src/effect/app-node-builder"
import { LayerNode } from "../src/effect/layer-node"
import { Global } from "../src/global"
import { Git } from "../src/git"
import { Database } from "../src/database/database"
import { EventV2 } from "../src/event"
import { AbsolutePath } from "../src/schema"
import { SessionV2 } from "../src/session"
import { SessionCopy } from "../src/session/copy"
import { SessionEvent } from "../src/session/event"
import { SessionMessage } from "../src/session/message"
import { Prompt } from "../src/session/prompt"
import { SessionExecution } from "../src/session/execution"
import { SessionSchema } from "../src/session/schema"
import { SessionStore } from "../src/session/store"
import { MessageTable, PartTable } from "../src/session/sql"
import { toLLMMessages } from "../src/session/runner/to-llm-message"
import { SessionV1 } from "../src/v1/session"
import { tmpdir } from "./fixture/tmpdir"

test("independent copies retain legacy compaction and tool-result tails without restoring discarded context", async () => {
  await using temp = await tmpdir()
  await Effect.gen(function* () {
    const sessions = yield* SessionV2.Service
    const store = yield* SessionStore.Service
    const database = yield* Database.Service
    const source = yield* sessions.create({ location: { directory: AbsolutePath.make(temp.path) } })
    const user = (index: number, text: string) =>
      Schema.decodeUnknownSync(SessionV1.WithParts)({
        info: {
          id: `msg_legacy_${index}`,
          sessionID: source.id,
          role: "user",
          time: { created: index },
          agent: "build",
          model: { providerID: "provider", modelID: "model" },
        },
        parts: [
          { id: `prt_legacy_${index}`, messageID: `msg_legacy_${index}`, sessionID: source.id, type: "text", text },
        ],
      })
    const discarded = user(1, "DISCARDED_LARGE_HISTORY")
    const tail = user(2, "RETAINED_RECENT_REQUEST")
    const marker = user(4, "/compact")
    const summary = Schema.decodeUnknownSync(SessionV1.WithParts)({
      info: {
        id: "msg_legacy_5",
        sessionID: source.id,
        role: "assistant",
        time: { created: 5, completed: 6 },
        parentID: marker.info.id,
        modelID: "model",
        providerID: "provider",
        mode: "build",
        agent: "build",
        path: { cwd: temp.path, root: temp.path },
        summary: true,
        cost: 0,
        tokens: { input: 1000, output: 20, reasoning: 0, cache: { read: 0, write: 0 } },
        finish: "stop",
      },
      parts: [
        {
          id: "prt_legacy_5",
          messageID: "msg_legacy_5",
          sessionID: source.id,
          type: "text",
          text: "ACTUAL_LEGACY_SUMMARY",
        },
      ],
    })
    const tool = Schema.decodeUnknownSync(SessionV1.WithParts)({
      info: {
        ...summary.info,
        id: "msg_legacy_3",
        time: { created: 3, completed: 4 },
        summary: false,
        parentID: tail.info.id,
      },
      parts: [
        {
          id: "prt_legacy_3",
          messageID: "msg_legacy_3",
          sessionID: source.id,
          type: "tool",
          callID: "call_original_read",
          tool: "read",
          state: {
            status: "completed",
            input: { filePath: "document.txt" },
            output: "RETAINED_TOOL_RESULT",
            title: "Read",
            metadata: {},
            time: { start: 3, end: 4 },
          },
        },
      ],
    })
    const compacted = Schema.decodeUnknownSync(SessionV1.WithParts)({
      ...marker,
      parts: [
        ...marker.parts,
        {
          id: "prt_compaction_marker",
          messageID: marker.info.id,
          sessionID: source.id,
          type: "compaction",
          auto: false,
          tail_start_id: tail.info.id,
        },
      ],
    })
    const history = [discarded, tail, tool, compacted, summary, user(7, "LATEST_USER_REQUEST")]
    for (const message of history) {
      yield* database.db
        .insert(MessageTable)
        .values({
          id: message.info.id,
          session_id: source.id,
          time_created: message.info.time.created,
          time_updated: message.info.time.created,
          data: message.info as SessionV1.Info,
        })
        .run()
        .pipe(Effect.orDie)
      yield* database.db
        .insert(PartTable)
        .values(
          message.parts.map((part) => ({
            id: part.id,
            message_id: message.info.id,
            session_id: source.id,
            time_created: message.info.time.created,
            time_updated: message.info.time.created,
            data: part as SessionV1.Part,
          })),
        )
        .run()
        .pipe(Effect.orDie)
    }
    const copy = yield* SessionCopy.copy({ source, id: SessionSchema.ID.create() }, sessions)
    expect(copy.parentID).toBeUndefined()
    const visible = yield* sessions.messages({ sessionID: copy.id, order: "asc" })
    expect(visible).toHaveLength(history.length)
    expect(JSON.stringify(visible)).toContain("DISCARDED_LARGE_HISTORY")
    expect(visible.filter((message) => message.type === "compaction")).toHaveLength(1)
    const request = JSON.stringify(toLLMMessages(yield* store.context(copy.id)))
    expect(request).not.toContain("DISCARDED_LARGE_HISTORY")
    expect(request).toContain("ACTUAL_LEGACY_SUMMARY")
    expect(request).toContain("RETAINED_RECENT_REQUEST")
    expect(request).toContain("RETAINED_TOOL_RESULT")
    expect(request).toContain("LATEST_USER_REQUEST")
    expect(request).toContain("call_original_read")
    expect(yield* database.db.select().from(MessageTable).all().pipe(Effect.orDie)).toHaveLength(history.length)
  }).pipe(
    Effect.provide(
      AppNodeBuilder.build(
        LayerNode.group([SessionV2.node, SessionStore.node, Database.node, EventV2.node, Git.node]),
        [
          [
            Global.node,
            Global.layerWith({ config: path.join(temp.path, "config"), data: path.join(temp.path, "data") }),
          ],
          [SessionExecution.node, SessionExecution.noopLayer],
        ],
      ),
    ),
    Effect.scoped,
    Effect.runPromise,
  )
}, 30_000)

function copyLayer(directory: string) {
  return AppNodeBuilder.build(
    LayerNode.group([SessionV2.node, SessionStore.node, Database.node, EventV2.node, Git.node]),
    [
      [Global.node, Global.layerWith({ config: path.join(directory, "config"), data: path.join(directory, "data") })],
      [SessionExecution.node, SessionExecution.noopLayer],
    ],
  )
}

const writeLegacy = Effect.fn("copyTest.writeLegacy")(function* (message: typeof SessionV1.WithParts.Type) {
  const events = yield* EventV2.Service
  yield* events.publish(SessionV1.Event.MessageUpdated, { sessionID: message.info.sessionID, info: message.info })
  for (const part of message.parts)
    yield* events.publish(SessionV1.Event.PartUpdated, {
      sessionID: message.info.sessionID,
      time: message.info.time.created,
      part,
    })
})

test("copy snapshots current native visibility and valid scoped summaries independently of later parent clear", async () => {
  await using temp = await tmpdir()
  await Effect.gen(function* () {
    const sessions = yield* SessionV2.Service
    const store = yield* SessionStore.Service
    const events = yield* EventV2.Service
    const source = yield* sessions.create({ location: { directory: AbsolutePath.make(temp.path) } })
    const timestamp = yield* DateTime.now
    const first = SessionMessage.ID.make("msg_native_kept")
    const tail = SessionMessage.ID.make("msg_native_hidden")
    for (const [id, text] of [
      [first, "VISIBLE_PRECOMPACTION_PREFIX"],
      [tail, "HIDDEN_NATIVE_TAIL"],
    ] as const)
      yield* events.publish(SessionEvent.Prompted, {
        sessionID: source.id,
        messageID: id,
        timestamp,
        prompt: Prompt.make({ text }),
        delivery: "steer",
      })
    yield* events.publish(SessionEvent.RevertEvent.Staged, {
      sessionID: source.id,
      timestamp,
      revert: { messageID: tail, boundary: "before", messageIDs: [tail], revision: "copy-view", restoreFiles: false },
    })
    for (const [scope, text] of [
      ["obsolete", "INVALID_STAGED_SUMMARY"],
      ["copy-view", "VALID_STAGED_SUMMARY"],
    ] as const)
      yield* events.publish(SessionEvent.Compaction.Ended, {
        sessionID: source.id,
        timestamp,
        messageID: SessionMessage.ID.create(),
        reason: "auto",
        text,
        recent: "",
        revertContext: { sessionID: source.id, scope },
      })
    yield* events.publish(SessionEvent.Synthetic, {
      sessionID: source.id,
      timestamp,
      messageID: SessionMessage.ID.create(),
      text: "NEW_NOTIFICATION",
      metadata: { modelVisible: true },
    })
    // The caller's source predates the stage; copy must read the current persisted boundary.
    const child = yield* SessionCopy.copy({ source, id: SessionSchema.ID.create() }, sessions)
    const messages = yield* sessions.messages({ sessionID: child.id, order: "asc" })
    expect(messages).toHaveLength(3)
    expect(JSON.stringify(messages)).toContain("VISIBLE_PRECOMPACTION_PREFIX")
    expect(JSON.stringify(messages)).not.toContain("HIDDEN_NATIVE_TAIL")
    expect(JSON.stringify(messages)).not.toContain("INVALID_STAGED_SUMMARY")
    const context = JSON.stringify(toLLMMessages(yield* store.context(child.id)))
    expect(context).toContain("VALID_STAGED_SUMMARY")
    expect(context).toContain("NEW_NOTIFICATION")
    expect(context).not.toContain("VISIBLE_PRECOMPACTION_PREFIX")
    expect(child.revert).toBeUndefined()
    yield* events.publish(SessionEvent.RevertEvent.Cleared, { sessionID: source.id, timestamp })
    expect(JSON.stringify(yield* store.context(source.id))).toContain("HIDDEN_NATIVE_TAIL")
    expect(JSON.stringify(toLLMMessages(yield* store.context(child.id)))).toBe(context)
    yield* SessionCopy.copy({ source: yield* sessions.get(source.id), id: child.id }, sessions)
    expect(yield* sessions.messages({ sessionID: child.id, order: "asc" })).toEqual(messages)
  }).pipe(Effect.provide(copyLayer(temp.path)), Effect.scoped, Effect.runPromise)
}, 30_000)

for (const role of ["user", "assistant"] as const) {
  for (const frozen of [false, true]) {
    test(`copy filters ${frozen ? "frozen" : "legacy"} partial ${role} parts before legacy conversion`, async () => {
      await using temp = await tmpdir()
      await Effect.gen(function* () {
        const sessions = yield* SessionV2.Service
        const events = yield* EventV2.Service
        const source = yield* sessions.create({ location: { directory: AbsolutePath.make(temp.path) } })
        const timestamp = yield* DateTime.now
        const id = SessionV1.MessageID.make("msg_legacy_partial")
        const cut = "prt_002_cut"
        const message = Schema.decodeUnknownSync(SessionV1.WithParts)({
          info:
            role === "user"
              ? {
                  id,
                  sessionID: source.id,
                  role,
                  agent: "build",
                  model: { providerID: "provider", modelID: "model" },
                  time: { created: 1 },
                }
              : {
                  id,
                  sessionID: source.id,
                  role,
                  agent: "build",
                  mode: "build",
                  modelID: "model",
                  providerID: "provider",
                  parentID: "msg_parent",
                  path: { cwd: temp.path, root: temp.path },
                  time: { created: 1, completed: 2 },
                  finish: "stop",
                  cost: 0,
                  tokens: { input: 1, output: 1, reasoning: 0, cache: { read: 0, write: 0 } },
                },
          parts: [
            { id: "prt_001_keep", messageID: id, sessionID: source.id, type: "text", text: "VISIBLE_LEGACY_PREFIX" },
            role === "user"
              ? { id: cut, messageID: id, sessionID: source.id, type: "text", text: "HIDDEN_PART" }
              : {
                  id: cut,
                  messageID: id,
                  sessionID: source.id,
                  type: "tool",
                  callID: "call_not_the_part_id",
                  tool: "read",
                  state: {
                    status: "completed",
                    input: { filePath: "hidden.txt" },
                    output: "HIDDEN_PART",
                    title: "Read",
                    metadata: {},
                    time: { start: 1, end: 2 },
                  },
                },
            { id: "prt_003_tail", messageID: id, sessionID: source.id, type: "text", text: "HIDDEN_PART_TAIL" },
          ],
        })
        yield* writeLegacy(message)
        const native = SessionMessage.ID.make("msg_hidden_native_after_partial")
        yield* events.publish(SessionEvent.Prompted, {
          sessionID: source.id,
          messageID: native,
          timestamp,
          prompt: Prompt.make({ text: "HIDDEN_NATIVE_AFTER_PARTIAL" }),
          delivery: "steer",
        })
        yield* events.publish(SessionEvent.RevertEvent.Staged, {
          sessionID: source.id,
          timestamp,
          revert: {
            messageID: SessionMessage.ID.make(id),
            partID: cut,
            ...(frozen
              ? {
                  boundary: "before" as const,
                  revision: "partial",
                  messageIDs: [native],
                  partIDs: [cut, "prt_003_tail"],
                }
              : {}),
          },
        })
        const child = yield* SessionCopy.copy({ source, id: SessionSchema.ID.create() }, sessions)
        const messages = yield* sessions.messages({ sessionID: child.id, order: "asc" })
        expect(messages).toHaveLength(1)
        expect(messages[0].type).toBe(role)
        expect(JSON.stringify(messages)).toContain("VISIBLE_LEGACY_PREFIX")
        expect(JSON.stringify(messages)).not.toContain("HIDDEN_PART")
        expect(JSON.stringify(messages)).not.toContain("call_not_the_part_id")
        expect(JSON.stringify(messages)).not.toContain("HIDDEN_NATIVE_AFTER_PARTIAL")
        yield* events.publish(SessionEvent.RevertEvent.Cleared, { sessionID: source.id, timestamp })
        expect(JSON.stringify(yield* sessions.context(source.id))).toContain("HIDDEN_PART")
        expect(yield* sessions.messages({ sessionID: child.id, order: "asc" })).toEqual(messages)
      }).pipe(Effect.provide(copyLayer(temp.path)), Effect.scoped, Effect.runPromise)
    }, 30_000)
  }
}

test("mixed copy retains its legacy prefix once without reviving a hidden native legacy mirror", async () => {
  await using temp = await tmpdir()
  await Effect.gen(function* () {
    const sessions = yield* SessionV2.Service
    const events = yield* EventV2.Service
    const source = yield* sessions.create({ location: { directory: AbsolutePath.make(temp.path) } })
    const timestamp = yield* DateTime.now
    const kept = SessionMessage.ID.make("msg_native_keep")
    const hidden = SessionMessage.ID.make("msg_native_hide")
    for (const [id, text] of [
      [kept, "NATIVE_KEEP"],
      [hidden, "NATIVE_HIDE"],
    ] as const)
      yield* events.publish(SessionEvent.Prompted, {
        sessionID: source.id,
        messageID: id,
        timestamp,
        prompt: Prompt.make({ text }),
        delivery: "steer",
      })
    for (const [id, text] of [
      ["msg_legacy_keep", "LEGACY_KEEP"],
      [hidden, "LEGACY_MIRROR_HIDE"],
    ] as const)
      yield* writeLegacy(
        Schema.decodeUnknownSync(SessionV1.WithParts)({
          info: {
            id,
            sessionID: source.id,
            role: "user",
            time: { created: 1 },
            agent: "build",
            model: { providerID: "provider", modelID: "model" },
          },
          parts: [{ id: `prt_${id}`, sessionID: source.id, messageID: id, type: "text", text }],
        }),
      )
    yield* events.publish(SessionEvent.RevertEvent.Staged, {
      sessionID: source.id,
      timestamp,
      revert: { messageID: hidden, boundary: "before", messageIDs: [hidden], revision: "mixed" },
    })
    const child = yield* SessionCopy.copy({ source, id: SessionSchema.ID.create() }, sessions)
    const messages = yield* sessions.messages({ sessionID: child.id, order: "asc" })
    expect(messages.map((message) => (message.type === "user" ? message.text : message.type))).toEqual([
      "LEGACY_KEEP",
      "NATIVE_KEEP",
    ])
    yield* events.publish(SessionEvent.RevertEvent.Cleared, { sessionID: source.id, timestamp })
    expect(yield* sessions.messages({ sessionID: child.id, order: "asc" })).toEqual(messages)
  }).pipe(Effect.provide(copyLayer(temp.path)), Effect.scoped, Effect.runPromise)
}, 30_000)

for (const action of ["clear", "restage"] as const) {
  test(`copy captures one database snapshot when ${action} races the final native history read`, async () => {
    await using temp = await tmpdir()
    await Effect.gen(function* () {
      const sessions = yield* SessionV2.Service
      const events = yield* EventV2.Service
      const store = yield* SessionStore.Service
      const source = yield* sessions.create({ location: { directory: AbsolutePath.make(temp.path) } })
      const timestamp = yield* DateTime.now
      const first = SessionMessage.ID.make("msg_snapshot_prefix")
      const tail = SessionMessage.ID.make("msg_snapshot_hidden")
      for (const [id, text] of [
        [first, "CAPTURED_PREFIX"],
        [tail, "ORIGINAL_HIDDEN_TAIL"],
      ] as const)
        yield* events.publish(SessionEvent.Prompted, {
          sessionID: source.id,
          messageID: id,
          timestamp,
          prompt: Prompt.make({ text }),
          delivery: "steer",
        })
      yield* events.publish(SessionEvent.RevertEvent.Staged, {
        sessionID: source.id,
        timestamp,
        revert: { messageID: tail, boundary: "before", messageIDs: [tail], revision: "captured-view" },
      })
      yield* events.publish(SessionEvent.Compaction.Ended, {
        sessionID: source.id,
        timestamp,
        messageID: SessionMessage.ID.create(),
        reason: "auto",
        text: "CAPTURED_VALID_SUMMARY",
        recent: "",
        revertContext: { sessionID: source.id, scope: "captured-view" },
      })
      const reached = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      const changed = yield* Deferred.make<void>()
      const reader: SessionV2.Interface = {
        ...sessions,
        messages: (input) =>
          input.sessionID !== source.id
            ? sessions.messages(input)
            : Effect.gen(function* () {
                yield* Deferred.succeed(reached, undefined)
                yield* Deferred.await(release)
                return yield* sessions.messages(input)
              }),
      }
      const copying = yield* SessionCopy.copy({ source, id: SessionSchema.ID.create() }, reader).pipe(Effect.forkChild)
      yield* Deferred.await(reached)
      // Start the writer outside the reader fiber so it cannot inherit the reader transaction.
      const mutation =
        action === "clear"
          ? events.publish(SessionEvent.RevertEvent.Cleared, { sessionID: source.id, timestamp }).pipe(Effect.asVoid)
          : events
              .publish(SessionEvent.RevertEvent.Staged, {
                sessionID: source.id,
                timestamp,
                revert: { messageID: first, boundary: "before", messageIDs: [first, tail], revision: "new-view" },
              })
              .pipe(Effect.asVoid)
      const writing = yield* mutation.pipe(Effect.ensuring(Deferred.succeed(changed, undefined)), Effect.forkChild)
      // WAL can finish the writer concurrently; a single reserved connection must wait for release.
      // Bound the join instead of requiring the blocked writer to finish (which would deadlock).
      yield* Deferred.await(changed).pipe(Effect.timeoutOption(100))
      yield* Deferred.succeed(release, undefined)
      const child = yield* Fiber.join(copying)
      yield* Fiber.join(writing)
      const messages = yield* sessions.messages({ sessionID: child.id, order: "asc" })
      expect(messages.map((message) => message.type)).toEqual(["user", "compaction"])
      expect(JSON.stringify(messages)).toContain("CAPTURED_PREFIX")
      expect(JSON.stringify(messages)).toContain("CAPTURED_VALID_SUMMARY")
      expect(JSON.stringify(messages)).not.toContain("ORIGINAL_HIDDEN_TAIL")
      expect(JSON.stringify(yield* store.context(child.id))).toContain("CAPTURED_VALID_SUMMARY")
      expect(JSON.stringify(yield* sessions.messages({ sessionID: source.id, order: "asc" }))).not.toContain(
        "CAPTURED_VALID_SUMMARY",
      )
      expect((yield* sessions.get(source.id)).revert?.revision).toBe(action === "clear" ? undefined : "new-view")
    }).pipe(Effect.provide(copyLayer(temp.path)), Effect.scoped, Effect.runPromise)
  }, 30_000)
}
