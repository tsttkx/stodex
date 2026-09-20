import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test"
import { sqlite, setup, reset, removeMember } from "../../core/test/fixture/zen-auth"

let handler: typeof import("./routes/zen/util/handler").handler

beforeAll(async () => {
  await setup()
  const mod = await import("./routes/zen/util/handler")
  handler = mod.handler
})
beforeEach(reset)
afterAll(() => sqlite.close())

async function request() {
  const response = await handler(
    {
      request: new Request("https://example.test/zen/v1/chat/completions", {
        method: "POST",
        body: JSON.stringify({ model: "fixture" }),
      }),
    } as Parameters<typeof handler>[0],
    {
      format: "oa-compat",
      modelList: "full",
      parseApiKey: () => "sk-fixture",
      parseModel: () => "fixture",
      parseVariant: () => undefined,
      parseIsStream: () => false,
    },
  )
  expect(response.status).toBe(401)
  return response.json()
}

test("active member key passes authentication and reaches billing validation", async () => {
  expect(await request()).toMatchObject({ error: { type: "CreditsError" } })
})

test("removing a member invalidates their existing API key", async () => {
  await removeMember()
  expect(await request()).toMatchObject({ error: { type: "AuthError" } })
})

test.each(["workspace", "key"])("soft-deleted %s rejects the API key", async (table) => {
  sqlite.exec(`UPDATE \`${table}\` SET time_deleted = '2026-09-17 00:00:00'`)
  expect(await request()).toMatchObject({ error: { type: "AuthError" } })
})

test("deleting another member does not revoke an active member key", async () => {
  sqlite.exec(
    "INSERT INTO user (id, workspace_id, role, time_deleted) VALUES ('usr_other', 'wrk_one', 'member', '2026-09-17 00:00:00')",
  )
  expect(await request()).toMatchObject({ error: { type: "CreditsError" } })
})
