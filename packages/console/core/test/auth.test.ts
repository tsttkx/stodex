import { beforeAll, beforeEach, expect, mock, test } from "bun:test"
import { AsyncLocalStorage } from "node:async_hooks"
import { and, eq, getTableColumns, inArray, isNull, sql } from "drizzle-orm"
import { drizzle } from "drizzle-orm/mysql-proxy"
import { UserTable } from "@opencode-ai/console-core/schema/user.sql.js"

const requests = new AsyncLocalStorage<{ locals: Record<string, unknown> }>()
const session = { data: { current: "acc_one", account: { acc_one: { id: "acc_one", email: "one@example.test" } } } }
const queries: unknown[][] = []
const database = drizzle(async (query, params) => {
  if (!query.startsWith("select")) return { rows: [{ affectedRows: 1, insertId: 0 }] }
  queries.push(params)
  if (params[0] === "wrk_missing") return { rows: [] }
  const user = {
    id: `usr_${params[0]}`,
    workspaceID: params[0],
    accountID: "acc_one",
    role: params[0] === "wrk_a" ? "admin" : "member",
  }
  return { rows: [Object.keys(getTableColumns(UserTable)).map((key) => Reflect.get(user, key) ?? null)] }
})
let auth: typeof import("../../app/src/context/auth")

beforeAll(async () => {
  mock.module("solid-js/web", () => ({ getRequestEvent: () => requests.getStore() }))
  mock.module("@solidjs/start/http", () => ({ useSession: async () => session }))
  mock.module("@solidjs/router", () => ({
    redirect: (location: string) => new Response(null, { status: 302, headers: { location } }),
  }))
  mock.module("@openauthjs/openauth/client", () => ({ createClient: () => ({}) }))
  mock.module("@opencode-ai/console-resource", () => ({
    Resource: { ZEN_SESSION_SECRET: { value: "local-test-session-secret" } },
  }))
  mock.module("@opencode-ai/console-core/drizzle/index.js", () => ({
    and,
    eq,
    inArray,
    isNull,
    sql,
    Database: { use: <T>(fn: (tx: typeof database) => Promise<T>) => fn(database) },
  }))
  auth = await import("../../app/src/context/auth")
})

beforeEach(() => {
  queries.length = 0
})

test("account and workspace actors stay distinct within one request", async () => {
  await requests.run({ locals: {} }, async () => {
    expect(await auth.getActor()).toMatchObject({ type: "account" })
    expect(await auth.getActor("wrk_a")).toMatchObject({
      type: "user",
      properties: { workspaceID: "wrk_a", role: "admin" },
    })
    expect(await auth.getActor()).toMatchObject({ type: "account" })
  })
})

test("concurrent workspace resolutions retain their own identity and permissions", async () => {
  await requests.run({ locals: {} }, async () => {
    const actors = await Promise.all([auth.getActor("wrk_a"), auth.getActor("wrk_b"), auth.getActor("wrk_a")])
    expect(actors[0]).toMatchObject({ properties: { workspaceID: "wrk_a", role: "admin" } })
    expect(actors[1]).toMatchObject({ properties: { workspaceID: "wrk_b", role: "member" } })
    expect(actors[2]).toEqual(actors[0])
    expect(queries).toHaveLength(2)
  })
})

test("authorized workspace cannot satisfy an unauthorized workspace request", async () => {
  await requests.run({ locals: {} }, async () => {
    await auth.getActor("wrk_a")
    await expect(auth.getActor("wrk_missing")).rejects.toMatchObject({ status: 302 })
  })
})

test("existing actor invalidation clears workspace caches", async () => {
  const event = { locals: {} as Record<string, unknown> }
  await requests.run(event, async () => {
    await auth.getActor("wrk_a")
    await auth.getActor("wrk_a")
    expect(queries).toHaveLength(1)
    event.locals.actor = undefined
    await auth.getActor("wrk_a")
    expect(queries).toHaveLength(2)
  })
})

test("actor cache never crosses request boundaries", async () => {
  await requests.run({ locals: {} }, () => auth.getActor("wrk_a"))
  await requests.run({ locals: {} }, () => auth.getActor("wrk_a"))
  expect(queries).toHaveLength(2)
})
