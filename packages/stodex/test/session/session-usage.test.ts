import { expect } from "bun:test"
import { Effect } from "effect"
import { sql } from "drizzle-orm"
import { AppNodeBuilder } from "@stodex-ai/core/effect/app-node-builder"
import { LayerNode } from "@stodex-ai/core/effect/layer-node"
import { Database } from "@stodex-ai/core/database/database"
import { CrossSpawnSpawner } from "@stodex-ai/core/cross-spawn-spawner"
import { SessionProjector } from "@stodex-ai/core/session/projector"
import { Session } from "@/session/session"
import { MessageID, SessionID } from "@/session/schema"
import { RuntimeFlags } from "@/effect/runtime-flags"
import { provideInstance, tmpdirScoped } from "../fixture/fixture"
import { testEffect } from "../lib/effect"

const it = testEffect(AppNodeBuilder.build(
  LayerNode.group([Database.node, Session.node, SessionProjector.node, CrossSpawnSpawner.node]),
  [[RuntimeFlags.node, RuntimeFlags.layer({ experimentalWorkspaces: false })]],
))

it.instance("session usage sums legacy turns and counts tools without exposing transcript data", () => Effect.gen(function* () {
  const sessions = yield* Session.Service
  const info = yield* sessions.create({})
  yield* insertLegacy(info.id)
  expect(yield* sessions.usage([info.id])).toEqual({ [info.id]: { tokenCount: 360, toolCount: 2 } })
  expect(yield* sessions.usage([info.id], "context")).toEqual({ [info.id]: { tokenCount: 160, toolCount: 2 } })
}))

it.instance("session usage reads cumulative V2 counters and counts projected tools", () => Effect.gen(function* () {
  const sessions = yield* Session.Service
  const info = yield* sessions.create({})
  yield* insertProjected(info.id)
  expect(yield* sessions.usage([info.id])).toEqual({ [info.id]: { tokenCount: 1500, toolCount: 2 } })
  expect(yield* sessions.usage([info.id], "context")).toEqual({ [info.id]: { tokenCount: 5, toolCount: 2 } })
}))

it.instance("session usage prefers V2 without double counting legacy rows", () => Effect.gen(function* () {
  const sessions = yield* Session.Service
  const info = yield* sessions.create({})
  yield* insertLegacy(info.id)
  yield* insertProjected(info.id)
  expect(yield* sessions.usage([info.id, info.id])).toEqual({ [info.id]: { tokenCount: 1500, toolCount: 2 } })
  expect(yield* sessions.usage([info.id], "context")).toEqual({ [info.id]: { tokenCount: 5, toolCount: 2 } })
}))

it.instance("session usage handles missing and empty sessions in a mixed batch", () => Effect.gen(function* () {
  const sessions = yield* Session.Service
  const populated = yield* sessions.create({})
  const projected = yield* sessions.create({})
  const empty = yield* sessions.create({})
  yield* insertLegacy(populated.id)
  yield* insertProjected(projected.id)
  expect(yield* sessions.usage([])).toEqual({})
  expect(yield* sessions.usage([SessionID.make("ses_missing_usage")])).toEqual({})
  expect(yield* sessions.usage([empty.id], "context")).toEqual({ [empty.id]: { tokenCount: 0, toolCount: 0, usageKnown: false } })
  expect(yield* sessions.usage([populated.id, projected.id, SessionID.make("ses_missing_usage"), empty.id])).toEqual({
    [populated.id]: { tokenCount: 360, toolCount: 2 },
    [projected.id]: { tokenCount: 1500, toolCount: 2 },
    [empty.id]: { tokenCount: 0, toolCount: 0 },
  })
}))

it.instance("context usage follows a smaller settled turn and ignores an empty streaming stub without changing accounting", () => Effect.gen(function* () {
  const sessions = yield* Session.Service
  const database = yield* Database.Service
  const info = yield* sessions.create({})
  yield* insertProjected(info.id)
  const messageID = MessageID.ascending()
  const data = (input: number) => JSON.stringify({ content: [], tokens: { input, output: 2, reasoning: 3, cache: { read: 10, write: 20 } } })
  yield* database.db.run(sql`insert into session_message (id, session_id, type, seq, time_created, time_updated, data) values
    (${messageID}, ${info.id}, 'assistant', 4, 4, 4, ${data(1000)}),
    (${MessageID.ascending()}, ${info.id}, 'assistant', 5, 5, 5, ${JSON.stringify({ content: [], tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } } })})`)
  expect(yield* sessions.usage([info.id], "context")).toEqual({ [info.id]: { tokenCount: 1035, toolCount: 2 } })
  yield* database.db.run(sql`update session_message set data = ${data(100)} where id = ${messageID}`)
  expect(yield* sessions.usage([info.id], "context")).toEqual({ [info.id]: { tokenCount: 135, toolCount: 2 } })
  expect(yield* sessions.usage([info.id], "context")).toEqual({ [info.id]: { tokenCount: 135, toolCount: 2 } })
  expect(yield* sessions.usage([info.id])).toEqual({ [info.id]: { tokenCount: 1500, toolCount: 2 } })
}))

it.instance("context usage preserves known zero settlement and rejects explicit unknown usage", () => Effect.gen(function* () {
  const sessions = yield* Session.Service
  const database = yield* Database.Service
  const projected = yield* sessions.create({})
  const legacy = yield* sessions.create({})
  const tokens = (input: number, usageKnown: boolean) => ({
    content: [],
    usageKnown,
    tokens: { input, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
  })
  yield* database.db.run(sql`insert into session_message (id, session_id, type, seq, time_created, time_updated, data) values
    (${MessageID.ascending()}, ${projected.id}, 'assistant', 1, 1, 1, ${JSON.stringify(tokens(5000, true))}),
    (${MessageID.ascending()}, ${projected.id}, 'assistant', 2, 2, 2, ${JSON.stringify(tokens(0, true))}),
    (${MessageID.ascending()}, ${projected.id}, 'assistant', 3, 3, 3, ${JSON.stringify(tokens(9000, false))})`)
  yield* database.db.run(sql`insert into message (id, session_id, time_created, time_updated, data) values
    (${MessageID.ascending()}, ${legacy.id}, 1, 1, ${JSON.stringify({ role: "assistant", ...tokens(5000, true) })}),
    (${MessageID.ascending()}, ${legacy.id}, 2, 2, ${JSON.stringify({ role: "assistant", ...tokens(0, true) })}),
    (${MessageID.ascending()}, ${legacy.id}, 3, 3, ${JSON.stringify({ role: "assistant", ...tokens(9000, false) })})`)
  expect(yield* sessions.usage([projected.id, legacy.id], "context")).toEqual({
    [projected.id]: { tokenCount: 0, toolCount: 0 },
    [legacy.id]: { tokenCount: 0, toolCount: 0 },
  })
}))

it.instance("session usage excludes sessions owned by another project", () => Effect.gen(function* () {
  const sessions = yield* Session.Service
  const own = yield* sessions.create({})
  const otherDirectory = yield* tmpdirScoped({ git: true })
  const other = yield* sessions.create({}).pipe(provideInstance(otherDirectory))
  expect(other.projectID).not.toBe(own.projectID)
  yield* insertLegacy(own.id)
  yield* insertProjected(other.id)
  expect(yield* sessions.usage([own.id, other.id])).toEqual({ [own.id]: { tokenCount: 360, toolCount: 2 } })
  expect(yield* sessions.usage([own.id, other.id]).pipe(provideInstance(otherDirectory))).toEqual({
    [other.id]: { tokenCount: 1500, toolCount: 2 },
  })
}), { git: true })

function insertLegacy(sessionID: SessionID) {
  return Effect.gen(function* () {
    const database = yield* Database.Service
    const first = MessageID.ascending()
    const second = MessageID.ascending()
    const user = MessageID.ascending()
    const data = (input: number, output: number, role = "assistant") => JSON.stringify({
      role, tokens: { input, output, reasoning: 20, cache: { read: 30, write: 40 } },
    })
    yield* database.db.run(sql`insert into message (id, session_id, time_created, time_updated, data) values
      (${first}, ${sessionID}, 1, 1, ${data(100, 10)}),
      (${second}, ${sessionID}, 2, 2, ${data(50, 20)}),
      (${user}, ${sessionID}, 3, 3, ${data(9999, 9999, "user")})`)
    yield* database.db.run(sql`insert into part (id, message_id, session_id, time_created, time_updated, data) values
      (${first + "-read"}, ${first}, ${sessionID}, 1, 1, ${JSON.stringify({ type: "tool", tool: "read", state: { status: "completed", output: "PRIVATE LARGE OUTPUT" } })}),
      (${second + "-shell"}, ${second}, ${sessionID}, 2, 2, ${JSON.stringify({ type: "tool", tool: "shell", state: { status: "error" } })}),
      (${second + "-todo"}, ${second}, ${sessionID}, 2, 2, ${JSON.stringify({ type: "tool", tool: "todowrite" })}),
      (${second + "-text"}, ${second}, ${sessionID}, 2, 2, ${JSON.stringify({ type: "text", text: "PRIVATE TEXT" })})`)
  })
}

function insertProjected(sessionID: SessionID) {
  return Effect.gen(function* () {
    const database = yield* Database.Service
    yield* database.db.run(sql`update session set tokens_input = 100, tokens_output = 200, tokens_reasoning = 300,
      tokens_cache_read = 400, tokens_cache_write = 500 where id = ${sessionID}`)
    yield* database.db.run(sql`insert into session_message (id, session_id, type, seq, time_created, time_updated, data) values
      (${MessageID.ascending()}, ${sessionID}, 'assistant', 1, 1, 1, ${JSON.stringify({
        content: [
          { type: "text", id: "text", text: "PRIVATE LARGE OUTPUT" },
          { type: "tool", id: "read", name: "read", state: { status: "completed" } },
          { type: "tool", id: "todo", name: "todowrite", state: { status: "completed" } },
        ],
        tokens: { input: 1, output: 1, reasoning: 1, cache: { read: 1, write: 1 } },
      })}),
      (${MessageID.ascending()}, ${sessionID}, 'assistant', 2, 2, 2, ${JSON.stringify({
        content: [{ type: "tool", id: "shell", name: "shell", state: { status: "error" } }],
      })}),
      (${MessageID.ascending()}, ${sessionID}, 'user', 3, 3, 3, ${JSON.stringify({ text: "PRIVATE QUESTION" })})`)
  })
}
