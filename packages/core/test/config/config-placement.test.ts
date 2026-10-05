import path from "node:path"
import { describe, expect } from "bun:test"
import { Cause, Effect, Layer } from "effect"
import { sql } from "drizzle-orm"
import { EffectLogger } from "drizzle-orm/effect-core"
import { EffectDrizzleSqlite } from "@opencode-ai/effect-drizzle-sqlite"
import { Config } from "@opencode-ai/core/config"
import { Database } from "@opencode-ai/core/database/database"
import { DatabaseMigration } from "@opencode-ai/core/database/migration"
import sessionTaskIsolationDirectoryMigration from "@opencode-ai/core/database/migration/20260922123215_session_task_isolation_directory"
import { layer } from "../../src/database/sqlite.bun"
import { AppNodeBuilder } from "@opencode-ai/core/effect/app-node-builder"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { Global } from "@opencode-ai/core/global"
import { Location } from "@opencode-ai/core/location"
import { Policy } from "@opencode-ai/core/policy"
import { AbsolutePath } from "@opencode-ai/core/schema"
import { WorkspaceV2 } from "@opencode-ai/core/workspace"
import { location } from "../fixture/location"
import { tmpdir } from "../fixture/tmpdir"
import { testEffect } from "../lib/effect"

const it = testEffect(layer({ filename: ":memory:" }))

function check(
  scenario: (binding: Record<string, unknown>) => (Record<string, unknown> | null)[],
  expected: "origin" | "local" | "conflict",
  workspaceID?: WorkspaceV2.ID,
) {
  return Effect.acquireRelease(
    Effect.promise(() => tmpdir()),
    (temp) => Effect.promise(() => temp[Symbol.asyncDispose]()),
  ).pipe(Effect.flatMap((temp) => Effect.gen(function* () {
    const directory = path.join(temp.path, "work")
    const origin = path.join(temp.path, "source")
    yield* Effect.promise(() => Promise.all([
      Bun.write(path.join(directory, "stodex.json"), JSON.stringify({ model: "local" })),
      Bun.write(path.join(origin, "stodex.json"), JSON.stringify({ model: "origin" })),
    ]))
    const queries: { query: string; params: unknown[] }[] = []
    const db = yield* EffectDrizzleSqlite.make().pipe(
      Effect.provideService(EffectLogger, { logQuery: (query, params) => Effect.sync(() => {
        if (query.startsWith("select")) queries.push({ query, params })
      }) }),
      Effect.provide(EffectDrizzleSqlite.DefaultServices),
    )
    yield* db.run(sql`CREATE TABLE session (directory TEXT NOT NULL, metadata TEXT)`)
    yield* DatabaseMigration.applyOnly(db, [sessionTaskIsolationDirectoryMigration])
    const binding = { directory: temp.path, subpath: "work", phase: "active", origin: { directory: origin, ...(workspaceID ? { workspaceID } : {}) } }
    for (const metadata of scenario(binding)) {
      yield* db.run(sql`INSERT INTO session (directory, metadata) VALUES (${directory.replaceAll("\\", "/")}, ${metadata === null ? null : JSON.stringify(metadata)})`)
    }
    // A conflicting binding in another location must never affect this one.
    yield* db.run(sql`INSERT INTO session (directory, metadata) VALUES (${path.join(temp.path, "other").replaceAll("\\", "/")}, ${JSON.stringify({ taskIsolation: { ...binding, origin: { directory: temp.path } } })})`)
    const configLayer = AppNodeBuilder.build(LayerNode.group([Config.node, Policy.node]), [
      [Location.node, Layer.succeed(Location.Service, Location.Service.of(location({ directory: AbsolutePath.make(directory), ...(workspaceID ? { workspaceID } : {}) })))],
      [Global.node, Global.layerWith({ config: path.join(temp.path, "global") })],
      [Database.node, Layer.succeed(Database.Service, { db })],
    ])
    const result = yield* Effect.gen(function* () {
      const config = yield* Config.Service
      return yield* config.entries()
    }).pipe(Effect.provide(configLayer), Effect.exit)
    if (expected === "conflict") {
      expect(result._tag).toBe("Failure")
      if (result._tag === "Failure") expect(Cause.pretty(result.cause)).toContain("conflicting source configuration bindings")
    } else {
      expect(result._tag).toBe("Success")
      if (result._tag === "Success") expect(Config.latest(result.value, "model")).toBe(expected)
    }
    expect(queries).toHaveLength(1)
    // Execute the actual SQL emitted by Config against the same real SQLite
    // database, measuring what crosses the database/JS boundary.
    const projected = yield* db.$client.unsafe(queries[0]!.query, queries[0]!.params as string[])
    expect(JSON.stringify(projected).length).toBeLessThan(4096)
    expect(JSON.stringify(projected)).not.toContain("UNRELATED_FORK_HISTORY")
    const plan = yield* db.$client.unsafe(`EXPLAIN QUERY PLAN ${queries[0]!.query}`, queries[0]!.params as string[])
    expect(JSON.stringify(plan)).toContain("USING INDEX session_task_isolation_directory_idx")
  })))
}

describe("Config session placement projection", () => {
  it.live("retains active task origin and excludes large unrelated fork transcripts", () => check(binding => [
    { taskIsolation: binding, forkTranscript: { messages: ["UNRELATED_FORK_HISTORY".repeat(50_000)] } },
    { taskIsolation: binding },
    { forkTranscript: { messages: ["UNRELATED_FORK_HISTORY".repeat(50_000)] } },
  ], "origin"))

  it.live("treats all present Static Workflow keys including null and false as excluded", () => check(binding => [
    ...[null, false, 0, "", {}, []].map(staticWorkflow => ({ staticWorkflow, taskIsolation: binding })),
  ], "local", WorkspaceV2.ID.make("wrk_current")))

  it.live("ignores absent null scalar array and invalid task bindings", () => check(binding => [
    null, {}, ...[null, false, 1, "text", [], [binding], {}].map(taskIsolation => ({ taskIsolation })),
    { taskIsolation: { ...binding, phase: "completed" } },
    { taskIsolation: { ...binding, subpath: 1 } },
    { taskIsolation: { ...binding, origin: { directory: 1 } } },
    { taskIsolation: { ...binding, subpath: "other" } },
  ], "local"))

  it.live("does not inherit a different workspace's binding", () => check(binding => [
    { taskIsolation: { ...binding, origin: { ...(binding.origin as object), workspaceID: WorkspaceV2.ID.make("wrk_other") } } },
  ], "local", WorkspaceV2.ID.make("wrk_current")))

  it.live("retains matching explicit workspace placement", () => check(binding => [
    { taskIsolation: binding },
  ], "origin", WorkspaceV2.ID.make("wrk_matching")))

  it.live("preserves rejection of conflicting active origins", () => check(binding => [
    { taskIsolation: binding },
    { taskIsolation: { ...binding, origin: { directory: (binding.directory as string) } } },
  ], "conflict"))
})
