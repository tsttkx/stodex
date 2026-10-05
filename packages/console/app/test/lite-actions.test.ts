import { afterAll, beforeAll, beforeEach, expect, mock, test } from "bun:test"
import { sqlite, database } from "../../core/test/fixture/lite-actions"
import type { Actor } from "@opencode-ai/console-core/actor.js"

const actions = new Map<string, (...args: unknown[]) => Promise<unknown>>()
const calls: string[] = []
let userID = "usr_owner"
beforeAll(async () => {
  await mock.module("@opencode-ai/console-resource", () => ({
    Resource: { Database: { host: "unused.invalid", username: "fixture", password: "fixture" }, ZEN_LITE_PRICE: {} },
  }))
  await mock.module("drizzle-orm/planetscale-serverless", () => ({ drizzle: () => database }))
  await mock.module("../src/context/auth", () => ({
    getActor: async (workspaceID: string): Promise<Actor.Info> => ({
      type: "user",
      properties: { workspaceID, userID, accountID: "acc_fixture", role: "member" },
    }),
  }))
  await mock.module("@opencode-ai/console-core/billing.js", () => ({
    Billing: {
      generateSessionUrl: async () => {
        calls.push("portal")
        return "https://example.test/portal"
      },
    },
  }))
  await mock.module("@solidjs/router", () => ({
    action: (fn: (...args: unknown[]) => Promise<unknown>, name: string) => {
      actions.set(name, fn)
      return fn
    },
    query: (fn: unknown) => fn,
    json: (value: unknown) => Response.json(value),
    A: () => null,
    useParams: () => ({}),
    createAsync: () => undefined,
    useSubmission: () => ({}),
    useAction: () => undefined,
  }))
  await import("../src/routes/workspace/[id]/go/lite-section")
})
beforeEach(() => {
  calls.length = 0
  userID = "usr_owner"
  sqlite.exec(
    "DELETE FROM lite; DELETE FROM billing; INSERT INTO lite (id, workspace_id, user_id) VALUES ('lit_fixture', 'wrk_fixture', 'usr_owner'); INSERT INTO billing (id, workspace_id, lite) VALUES ('bil_fixture', 'wrk_fixture', '{}')",
  )
})
afterAll(() => {
  sqlite.close()
  mock.restore()
})

function form() {
  const value = new FormData()
  value.set("workspaceID", "wrk_fixture")
  value.set("useBalance", "true")
  return value
}
test.each(["other-member", "deleted-seat", "missing-seat"])(
  "%s cannot access the owner's subscription controls",
  async (state) => {
    if (state === "other-member") userID = "usr_other"
    if (state === "deleted-seat") sqlite.exec("UPDATE lite SET time_deleted = CURRENT_TIMESTAMP")
    if (state === "missing-seat") sqlite.exec("DELETE FROM lite")
    for (const [name, args] of [
      ["liteSessionUrl", ["wrk_fixture", "https://example.test"]],
      ["setLiteUseBalance", [form()]],
    ] as const) {
      const result = await actions.get(name)!(...args).catch((error: unknown) => error)
      const error =
        result instanceof Response ? (await result.json()).error : result instanceof Error ? result.message : undefined
      expect(error).toBeDefined()
    }
    expect(calls).toEqual([])
    expect(sqlite.query("SELECT lite FROM billing").get()).toEqual({ lite: "{}" })
  },
)
test("the subscribed member keeps both controls even without the admin role", async () => {
  const portal = await actions.get("liteSessionUrl")!("wrk_fixture", "https://example.test")
  expect(await (portal as Response).json()).toMatchObject({ data: "https://example.test/portal" })
  await actions.get("setLiteUseBalance")!(form())
  expect(calls).toEqual(["portal"])
  expect(sqlite.query("SELECT lite FROM billing").get()).toEqual({ lite: '{"useBalance":true}' })
})
