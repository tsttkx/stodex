import { expect, test } from "bun:test"
import path from "node:path"
import { Effect, Schema } from "effect"
import { AppNodeBuilder } from "../src/effect/app-node-builder"
import { LayerNode } from "../src/effect/layer-node"
import { Global } from "../src/global"
import { Git } from "../src/git"
import { Database } from "../src/database/database"
import { EventV2 } from "../src/event"
import { AbsolutePath } from "../src/schema"
import { SessionV2 } from "../src/session"
import { SessionCopy } from "../src/session/copy"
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
