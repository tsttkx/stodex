import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test"
import { Actor } from "../src/actor"
import { sqlite, setup, reset } from "./fixture/zen-auth"

let provider: typeof import("../src/provider").Provider

beforeAll(async () => {
  await setup()
  const module = await import("../src/provider")
  provider = module.Provider
})
beforeEach(reset)
afterAll(() => sqlite.close())

test.each(["admin", "member"] as const)("provider list does not expose credentials to %s clients", async (role) => {
  const credentials = "sk-provider-secret-that-must-stay-on-the-server"
  sqlite
    .query("INSERT INTO provider (id, workspace_id, provider, credentials) VALUES (?, ?, ?, ?)")
    .run("prv_one", "wrk_one", "openai", credentials)
  sqlite
    .query("INSERT INTO provider (id, workspace_id, provider, credentials) VALUES (?, ?, ?, ?)")
    .run("prv_other", "wrk_other", "anthropic", "other-workspace-secret")
  const list = await Actor.provide(
    "user",
    {
      workspaceID: "wrk_one",
      userID: "usr_one",
      accountID: "acc_one",
      role,
    },
    () => provider.list(),
  )
  expect(list).toHaveLength(1)
  expect(list[0]).toMatchObject({ provider: "openai", credentials: undefined })
  expect(JSON.stringify(list)).not.toContain(credentials)
  expect(JSON.stringify(list)).not.toContain("other-workspace-secret")
  expect(list[0]?.credentialsDisplay).toBe("sk-provi...e-server")
})

test("short credentials are completely masked in the list", async () => {
  sqlite
    .query("INSERT INTO provider (id, workspace_id, provider, credentials) VALUES (?, ?, ?, ?)")
    .run("prv_one", "wrk_one", "openai", "short-secret")
  const list = await Actor.provide(
    "user",
    {
      workspaceID: "wrk_one",
      userID: "usr_one",
      accountID: "acc_one",
      role: "admin",
    },
    () => provider.list(),
  )
  expect(JSON.stringify(list)).not.toContain("short-secret")
  expect(list[0]?.credentialsDisplay).toBe("********")
})
