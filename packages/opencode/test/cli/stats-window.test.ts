import { expect } from "bun:test"
import { Effect, Schema } from "effect"
import { eq } from "drizzle-orm"
import { AppNodeBuilder } from "@opencode-ai/core/effect/app-node-builder"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { Database } from "@opencode-ai/core/database/database"
import { CrossSpawnSpawner } from "@opencode-ai/core/cross-spawn-spawner"
import { SessionProjector } from "@opencode-ai/core/session/projector"
import { SessionMessageTable, SessionTable } from "@opencode-ai/core/session/sql"
import { SessionMessage } from "@opencode-ai/core/session/message"
import { ModelV2 } from "@opencode-ai/core/model"
import { ProviderV2 } from "@opencode-ai/core/provider"
import { Session } from "../../src/session/session"
import { MessageID, PartID, SessionID } from "../../src/session/schema"
import { RuntimeFlags } from "../../src/effect/runtime-flags"
import { InstanceRef } from "../../src/effect/instance-ref"
import { aggregateSessionStats } from "../../src/cli/cmd/stats"
import { provideInstance, tmpdirScoped } from "../fixture/fixture"
import { testEffect } from "../lib/effect"

const it = testEffect(
  AppNodeBuilder.build(LayerNode.group([Database.node, Session.node, SessionProjector.node, CrossSpawnSpawner.node]), [
    [RuntimeFlags.node, RuntimeFlags.layer({ experimentalWorkspaces: false })],
  ]),
)

it.instance("stats counts only messages in the rolling window and ignores a metadata-only session update", () =>
  Effect.gen(function* () {
    const sessions = yield* Session.Service
    const now = Date.now()
    const mixed = yield* seed(now - 3 * 86_400_000)
    const renamed = yield* seed(now - 3 * 86_400_000)
    yield* turn(mixed.id, now - 2 * 86_400_000, { name: "old", cost: 90, input: 900, tool: "old_tool" })
    yield* turn(mixed.id, now - 60_000, { name: "recent", cost: 2, input: 10, tool: "new_tool" })
    yield* turn(renamed.id, now - 2 * 86_400_000, { name: "renamed", cost: 50, input: 500 })
    yield* sessions.setMetadata({ sessionID: renamed.id, metadata: { note: "edited today" } })
    expect((yield* sessions.get(renamed.id)).time.updated).toBeGreaterThanOrEqual(now)
    const empty = yield* seed(now)
    const user = yield* seed(now)
    yield* sessions.updateMessage({
      id: MessageID.ascending(),
      sessionID: user.id,
      role: "user",
      time: { created: now - 30_000 },
      agent: "general",
      model: { providerID: ProviderV2.ID.make("test"), modelID: ModelV2.ID.make("user-only") },
    })
    const result = yield* aggregateSessionStats(1)
    expect(result.totalSessions).toBe(2)
    expect(result.totalMessages).toBe(2)
    expect(result.totalCost).toBe(2)
    expect(result.totalTokens).toEqual({ input: 10, output: 2, reasoning: 3, cache: { read: 4, write: 5 } })
    expect(result.toolUsage).toEqual({ new_tool: 1 })
    expect(result.modelUsage).toEqual({
      "test/recent": { messages: 1, cost: 2, tokens: { input: 10, output: 5, cache: { read: 4, write: 5 } } },
    })
    expect(result.days).toBe(1)
    expect(result.costPerDay).toBe(2)
    expect(result.tokensPerSession).toBe(12)
    expect(result.medianTokensPerSession).toBe(12)
    expect(result.dateRange).toEqual({ earliest: now - 60_000, latest: now - 30_000 })
    expect((yield* sessions.get(empty.id)).cost).toBe(1000)
  }),
)

it.instance(
  "stats --days 0 includes local midnight and uses assistant creation time across completion boundaries",
  () =>
    Effect.gen(function* () {
      const now = Date.now()
      const midnight = new Date(now)
      midnight.setHours(0, 0, 0, 0)
      const cutoff = midnight.getTime()
      const session = yield* seed(cutoff - 86_400_000)
      yield* turn(session.id, cutoff - 1, { name: "before", cost: 90, input: 900, completed: cutoff + 1 })
      yield* turn(session.id, cutoff, { name: "boundary", cost: 2, input: 10, completed: now + 60_000 })
      yield* turn(session.id, now + 86_400_000, { name: "future", cost: 80, input: 800 })
      const result = yield* aggregateSessionStats(0)
      expect(result.totalSessions).toBe(1)
      expect(result.totalMessages).toBe(1)
      expect(result.totalCost).toBe(2)
      expect(Object.keys(result.modelUsage)).toEqual(["test/boundary"])
      expect(result.dateRange).toEqual({ earliest: cutoff, latest: cutoff })
      expect(result.days).toBe(1)
      expect(result.costPerDay).toBe(2)
    }),
)

it.instance("stats does not miss dated messages when an imported session update timestamp is older", () =>
  Effect.gen(function* () {
    const now = Date.now()
    const session = yield* seed(now - 3 * 86_400_000)
    yield* turn(session.id, now - 60_000, { name: "imported", cost: 3, input: 20 })
    const result = yield* aggregateSessionStats(0.5)
    expect(result.totalSessions).toBe(1)
    expect(result.totalCost).toBe(3)
    expect(result.days).toBe(0.5)
    expect(result.costPerDay).toBe(6)
  }),
)

it.instance("stats keeps cumulative all-time counters and counts empty sessions", () =>
  Effect.gen(function* () {
    const now = Date.now()
    const populated = yield* seed(now - 4 * 86_400_000)
    yield* seed(now)
    yield* turn(populated.id, now - 3 * 86_400_000, { name: "old", cost: 1, input: 10 })
    const result = yield* aggregateSessionStats()
    expect(result.totalSessions).toBe(2)
    expect(result.totalMessages).toBe(1)
    expect(result.totalCost).toBe(2000)
    expect(result.totalTokens).toEqual({ input: 2000, output: 200, reasoning: 60, cache: { read: 80, write: 100 } })
    expect(result.days).toBe(4)
    expect(result.tokensPerSession).toBe(1220)
    expect(result.medianTokensPerSession).toBe(1220)
  }),
)

it.instance("stats windows with no dated messages have zero totals and keep their requested duration", () =>
  Effect.gen(function* () {
    const session = yield* seed(Date.now())
    yield* turn(session.id, Date.now() - 3 * 86_400_000, { name: "old", cost: 90, input: 900 })
    for (const days of [0, 1, 2]) {
      const result = yield* aggregateSessionStats(days)
      expect(result.totalSessions).toBe(0)
      expect(result.totalMessages).toBe(0)
      expect(result.totalCost).toBe(0)
      expect(result.totalTokens).toEqual({ input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } })
      expect(result.modelUsage).toEqual({})
      expect(result.toolUsage).toEqual({})
      expect(result.days).toBe(days || 1)
      expect(result.costPerDay).toBe(0)
      expect(result.tokensPerSession).toBe(0)
      expect(result.medianTokensPerSession).toBe(0)
    }
  }),
)

it.instance(
  "stats preserves explicit and current project filters within date windows",
  () =>
    Effect.gen(function* () {
      const sessions = yield* Session.Service
      const now = Date.now()
      const own = yield* seed(now)
      const otherDirectory = yield* tmpdirScoped({ git: true })
      const other = yield* seed(now).pipe(provideInstance(otherDirectory))
      expect(other.projectID).not.toBe(own.projectID)
      yield* turn(own.id, now - 60_000, { name: "own", cost: 2, input: 10 })
      yield* turn(other.id, now - 60_000, { name: "other", cost: 3, input: 20 })
      const project = yield* sessions.get(own.id)
      expect((yield* aggregateSessionStats(1, own.projectID)).totalCost).toBe(2)
      expect((yield* aggregateSessionStats(1, other.projectID)).totalCost).toBe(3)
      expect((yield* aggregateSessionStats(1, "missing-project")).totalSessions).toBe(0)
      const current = yield* InstanceRef
      expect(current?.project.id).toBe(project.projectID)
      expect((yield* aggregateSessionStats(1, "", current?.project)).totalCost).toBe(2)
      expect((yield* aggregateSessionStats(1)).totalCost).toBe(5)
    }),
  { git: true },
)

it.instance("stats filters the full paginated transcript before aggregating usage", () =>
  Effect.gen(function* () {
    const now = Date.now()
    const session = yield* seed(now)
    for (let index = 0; index < 52; index++) {
      yield* turn(session.id, now - 3 * 86_400_000 + index, { name: "old", cost: 1, input: 1 })
    }
    yield* turn(session.id, now - 60_000, { name: "recent", cost: 2, input: 10 })
    const result = yield* aggregateSessionStats(1)
    expect(result.totalMessages).toBe(1)
    expect(result.totalCost).toBe(2)
    expect(Object.keys(result.modelUsage)).toEqual(["test/recent"])
  }),
)

it.instance("stats windows include V2 persisted message usage without substituting cumulative session counters", () =>
  Effect.gen(function* () {
    const now = Date.now()
    const session = yield* seed(now)
    const database = yield* Database.Service
    const ids: MessageID[] = []
    for (const [index, entry] of [
      { created: now - 3 * 86_400_000, name: "old-v2", input: 900, cost: 90 },
      { created: now - 60_000, name: "recent-v2", input: 10, cost: 2 },
    ].entries()) {
      const message = Schema.encodeSync(SessionMessage.Assistant)(
        Schema.decodeUnknownSync(SessionMessage.Assistant)({
          id: MessageID.ascending(),
          type: "assistant",
          agent: "general",
          model: { id: entry.name, providerID: "test" },
          time: { created: entry.created, completed: entry.created + 1 },
          cost: entry.cost,
          tokens: { input: entry.input, output: 2, reasoning: 3, cache: { read: 4, write: 5 } },
          content: [
            {
              type: "tool",
              id: `tool_${index}`,
              name: entry.name,
              time: { created: entry.created, completed: entry.created + 1 },
              state: { status: "completed", input: {}, content: [], structured: {} },
            },
          ],
        }),
      )
      const { id, type, ...data } = message
      ids.push(MessageID.make(id))
      yield* database.db
        .insert(SessionMessageTable)
        .values({
          id: SessionMessage.ID.make(id),
          session_id: session.id,
          type,
          seq: index + 1,
          time_created: entry.created,
          time_updated: entry.created,
          data,
        })
        .run()
    }
    const result = yield* aggregateSessionStats(1)
    expect(result.totalSessions).toBe(1)
    expect(result.totalMessages).toBe(1)
    expect(result.totalCost).toBe(2)
    expect(result.totalTokens).toEqual({ input: 10, output: 2, reasoning: 3, cache: { read: 4, write: 5 } })
    expect(result.modelUsage["test/recent-v2"]).toEqual({
      messages: 1,
      cost: 2,
      tokens: { input: 10, output: 5, cache: { read: 4, write: 5 } },
    })
    expect(result.toolUsage).toEqual({ "recent-v2": 1 })
    yield* turn(session.id, now - 120_000, { name: "legacy-prefix", cost: 1, input: 20, tool: "prefix-tool" })
    yield* turn(session.id, now - 60_000, {
      id: ids[1],
      name: "duplicate",
      cost: 999,
      input: 999,
      tool: "duplicate-tool",
    })
    const mixed = yield* aggregateSessionStats(1)
    expect(mixed.totalMessages).toBe(2)
    expect(mixed.totalCost).toBe(3)
    expect(mixed.totalTokens.input).toBe(30)
    expect(mixed.toolUsage).toEqual({ "prefix-tool": 1, "recent-v2": 1 })
    expect(Object.keys(mixed.modelUsage).sort()).toEqual(["test/legacy-prefix", "test/recent-v2"])
    const all = yield* aggregateSessionStats()
    expect(all.totalMessages).toBe(3)
    expect(all.totalCost).toBe(1000)
    expect(all.totalTokens.input).toBe(1000)
    expect(Object.keys(all.modelUsage).sort()).toEqual(["test/legacy-prefix", "test/old-v2", "test/recent-v2"])
  }),
)

function seed(created: number) {
  return Effect.gen(function* () {
    const sessions = yield* Session.Service
    const database = yield* Database.Service
    const session = yield* sessions.create({})
    yield* Effect.addFinalizer(() => sessions.remove(session.id).pipe(Effect.orDie))
    yield* database.db
      .update(SessionTable)
      .set({
        time_created: created,
        time_updated: created,
        cost: 1000,
        tokens_input: 1000,
        tokens_output: 100,
        tokens_reasoning: 30,
        tokens_cache_read: 40,
        tokens_cache_write: 50,
      })
      .where(eq(SessionTable.id, session.id))
      .run()
    return session
  })
}

function turn(
  sessionID: SessionID,
  created: number,
  input: {
    name: string
    cost: number
    input: number
    completed?: number
    tool?: string
    id?: MessageID
  },
) {
  return Effect.gen(function* () {
    const sessions = yield* Session.Service
    const id = input.id ?? MessageID.ascending()
    yield* sessions.updateMessage({
      id,
      sessionID,
      role: "assistant",
      parentID: MessageID.ascending(),
      providerID: ProviderV2.ID.make("test"),
      modelID: ModelV2.ID.make(input.name),
      agent: "general",
      mode: "general",
      path: { cwd: "/", root: "/" },
      time: { created, ...(input.completed === undefined ? {} : { completed: input.completed }) },
      cost: input.cost,
      tokens: { input: input.input, output: 2, reasoning: 3, cache: { read: 4, write: 5 } },
    })
    if (!input.tool) return
    yield* sessions.updatePart({
      id: PartID.ascending(),
      sessionID,
      messageID: id,
      type: "tool",
      tool: input.tool,
      callID: "fixture",
      state: {
        status: "completed",
        input: {},
        output: "fixture",
        title: "fixture",
        metadata: {},
        time: { start: created, end: created },
      },
    })
  })
}
