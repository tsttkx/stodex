import { afterAll, beforeAll, beforeEach, expect, mock, test } from "bun:test"
import { AsyncLocalStorage } from "node:async_hooks"
import { sqlite, database } from "../../core/test/fixture/auth-workspace"

const requests = new AsyncLocalStorage<{ locals: Record<string, unknown> }>()
let getActor: typeof import("../src/context/auth").getActor
beforeAll(async () => {
  await mock.module("@opencode-ai/console-resource", () => ({
    Resource: {
      Database: { host: "unused.invalid", username: "fixture", password: "fixture" },
      ZEN_SESSION_SECRET: { value: "local-test-session-secret" },
    },
  }))
  await mock.module("drizzle-orm/planetscale-serverless", () => ({ drizzle: () => database }))
  await mock.module("solid-js/web", () => ({ getRequestEvent: () => requests.getStore() }))
  await mock.module("@solidjs/start/http", () => ({
    useSession: async () => ({
      data: { current: "acc_fixture", account: { acc_fixture: { id: "acc_fixture", email: "fixture@example.test" } } },
    }),
  }))
  await mock.module("@openauthjs/openauth/client", () => ({ createClient: () => ({}) }))
  await mock.module("@solidjs/router", () => ({
    redirect: (location: string) => new Response(null, { status: 302, headers: { location } }),
  }))
  getActor = (await import("../src/context/auth")).getActor
})
beforeEach(() => {
  sqlite.exec(
    "DELETE FROM workspace; DELETE FROM user; INSERT INTO workspace (id, name) VALUES ('wrk_fixture', 'Fixture'); INSERT INTO user (id, workspace_id, account_id, name, role) VALUES ('usr_fixture', 'wrk_fixture', 'acc_fixture', 'Fixture', 'admin')",
  )
})
afterAll(() => {
  sqlite.close()
  mock.restore()
})
const actor = () => requests.run({ locals: {} }, () => getActor("wrk_fixture"))

test.each(["admin", "member"])("active workspace preserves the %s role", async (role) => {
  sqlite.query("UPDATE user SET role = ?").run(role)
  expect(await actor()).toMatchObject({
    type: "user",
    properties: { workspaceID: "wrk_fixture", userID: "usr_fixture", role },
  })
})
test.each([
  "UPDATE workspace SET time_deleted = '2026-10-02'",
  "DELETE FROM workspace",
  "UPDATE user SET time_deleted = '2026-10-02'",
  "UPDATE user SET account_id = 'acc_other'",
])("revoked placement cannot produce a workspace actor: %s", async (sql) => {
  sqlite.exec(sql)
  const result = await actor().catch((error: unknown) => error)
  expect(result).toBeInstanceOf(Response)
  expect((result as Response).status).toBe(302)
  expect(sqlite.query("SELECT time_seen FROM user").get()).toEqual({ time_seen: null })
})
