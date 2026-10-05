import { afterAll, beforeAll, describe, expect, mock, test } from "bun:test"
import { createPool, readMigrations } from "../../core/test/fixture/mysql"
import type { Actor } from "@opencode-ai/console-core/actor.js"

const mysqlURL = process.env.STODEX_TEST_MYSQL_URL
describe.skipIf(!mysqlURL)("workspace cost aggregation against MySQL", () => {
  const name = `stodex_costs_${crypto.randomUUID().replaceAll("-", "")}`
  const connection = new URL(mysqlURL ?? "mysql://root@127.0.0.1:43316")
  if (!["127.0.0.1", "localhost", "[::1]"].includes(connection.hostname)) throw new Error("Local MySQL required")
  const admin = createPool(connection.toString())
  connection.pathname = `/${name}`
  const pool = createPool({ uri: connection.toString(), multipleStatements: true, dateStrings: true })
  let role: "admin" | "member" = "admin"
  let calls = 0
  let getCosts: typeof import("../src/routes/workspace/[id]/usage/graph-section").getCosts
  beforeAll(async () => {
    await admin.query("CREATE DATABASE ??", [name])
    for (const migration of readMigrations()) await pool.query(migration.sql.join("\n"))
    await mock.module("@opencode-ai/console-resource", () => ({
      Resource: { Database: { host: "unused.invalid", username: "fixture", password: "fixture" } },
    }))
    await mock.module("@planetscale/database", () => ({
      Client: class {
        async execute(sql: string, params: unknown[], options: { as: string }) {
          calls++
          const [rows] = await pool.query({ sql, rowsAsArray: options.as === "array" }, params)
          return { rows, rowsAffected: 0, insertId: "0" }
        }
      },
    }))
    await mock.module("../src/context/auth", () => ({
      getActor: async (workspaceID: string): Promise<Actor.Info> => ({
        type: "user",
        properties: { workspaceID, userID: "usr_fixture", accountID: "acc_fixture", role },
      }),
    }))
    await mock.module("@solidjs/router", () => ({ createAsync: () => undefined, useParams: () => ({}), A: () => null }))
    getCosts = (await import("../src/routes/workspace/[id]/usage/graph-section")).getCosts
    for (const [index, date] of [
      "2026-03-01 04:59:59",
      "2026-03-01 05:00:00",
      "2026-03-08 05:00:00",
      "2026-03-09 03:59:59",
      "2026-03-09 04:00:00",
      "2026-04-01 03:59:59",
      "2026-04-01 04:00:00",
    ].entries())
      await pool.query(
        "INSERT INTO `usage` (id, workspace_id, time_created, model, provider, input_tokens, output_tokens, cost) VALUES (?, 'wrk_fixture', ?, 'fixture', 'fixture', 0, 0, ?)",
        [`usg_${index}`, date, index + 1],
      )
    for (const plan of ["sub", "lite", "byok"])
      await pool.query(
        "INSERT INTO `usage` (id, workspace_id, time_created, model, provider, input_tokens, output_tokens, cost, enrichment) VALUES (?, 'wrk_fixture', '2026-03-10 12:00:00', 'fixture', 'fixture', 0, 0, 10, ?)",
        [`usg_${plan}`, JSON.stringify({ plan })],
      )
    await pool.query(
      "INSERT INTO `usage` (id, workspace_id, time_created, model, provider, input_tokens, output_tokens, cost) VALUES ('usg_foreign', 'wrk_foreign', '2026-03-10 12:00:00', 'private', 'fixture', 0, 0, 999)",
    )
  }, 120_000)
  afterAll(async () => {
    await pool.end()
    await admin.query("DROP DATABASE IF EXISTS ??", [name])
    await admin.end()
    mock.restore()
  })
  test("calendar grouping includes exact local month boundaries and DST dates", async () => {
    const result = await getCosts("wrk_fixture", 2026, 2, "America/New_York")
    expect(result.usage.filter((row) => row.plan === null).sort((a, b) => a.date.localeCompare(b.date))).toEqual([
      { date: "2026-03-01", model: "fixture", totalCost: 2, keyId: null, plan: null },
      { date: "2026-03-08", model: "fixture", totalCost: 7, keyId: null, plan: null },
      { date: "2026-03-09", model: "fixture", totalCost: 5, keyId: null, plan: null },
      { date: "2026-03-31", model: "fixture", totalCost: 6, keyId: null, plan: null },
    ])
    expect(
      result.usage
        .filter((row) => row.plan)
        .map((row) => row.plan)
        .sort(),
    ).toEqual(["byok", "lite", "sub"])
    expect(result.usage.some((row) => row.model === "private")).toBe(false)
  })
  test("the administrator-only chart rejects member access before SQL", async () => {
    role = "member"
    const initial = calls
    const result = await getCosts("wrk_fixture", 2026, 2, "UTC").catch((error: unknown) => error)
    role = "admin"
    expect(result).toBeInstanceOf(Error)
    expect(calls).toBe(initial)
  })
})
