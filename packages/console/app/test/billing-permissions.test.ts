import { afterAll, beforeAll, beforeEach, expect, mock, test } from "bun:test"
import { sqlite, database } from "../../core/test/fixture/billing-actions"
import type { Actor } from "@opencode-ai/console-core/actor.js"

const actions = new Map<string, ((...args: unknown[]) => Promise<unknown>)[]>()
const calls: string[] = []
let role: "admin" | "member" = "member"

beforeAll(async () => {
  await mock.module("@opencode-ai/console-resource", () => ({
    Resource: { Database: { host: "unused.invalid", username: "fixture", password: "fixture" }, ZEN_LITE_PRICE: {} },
  }))
  await mock.module("drizzle-orm/planetscale-serverless", () => ({ drizzle: () => database }))
  await mock.module("../src/context/auth", () => ({
    getActor: async (workspaceID: string): Promise<Actor.Info> => ({
      type: "user",
      properties: { workspaceID, userID: "usr_fixture", accountID: "acc_fixture", role },
    }),
  }))
  await mock.module("@opencode-ai/console-core/billing.js", () => ({
    Billing: Object.fromEntries(
      [
        "generateCheckoutUrl",
        "generateSessionUrl",
        "generateReceiptUrl",
        "subscribeBlack",
        "redeemCoupon",
        "payments",
        "reload",
      ].map((name) => [
        name,
        async () => {
          calls.push(name)
          return "fixture"
        },
      ]),
    ),
  }))
  await mock.module("@opencode-ai/console-core/user.js", () => ({
    User: { getAuthEmail: async () => "fixture@example.test" },
  }))
  const capture = (callback: (...args: unknown[]) => Promise<unknown>, name: string) => {
    actions.set(name, [...(actions.get(name) ?? []), callback])
    return callback
  }
  await mock.module("@solidjs/router", () => ({
    action: capture,
    query: capture,
    json: (value: unknown) => Response.json(value),
    A: () => null,
    useParams: () => ({}),
    createAsync: () => undefined,
    useSubmission: () => ({}),
    useAction: () => undefined,
  }))
  await import("../src/routes/workspace/[id]/billing/billing-section")
  await import("../src/routes/workspace/[id]/billing/black-section")
  await import("../src/routes/workspace/[id]/billing/payment-section")
  await import("../src/routes/workspace/[id]/billing/redeem-section")
  await import("../src/routes/workspace/[id]/billing/reload-section")
})
beforeEach(() => {
  role = "member"
  calls.length = 0
  sqlite.exec(
    "DELETE FROM billing; INSERT INTO billing (id, workspace_id, balance, subscription, subscription_plan, time_subscription_booked) VALUES ('bil_fixture', 'wrk_fixture', 100, '{}', '20', '2026-01-01')",
  )
})
afterAll(() => {
  sqlite.close()
  mock.restore()
})

function form(values: Record<string, string>) {
  const result = new FormData()
  for (const [key, value] of Object.entries({ workspaceID: "wrk_fixture", ...values })) result.set(key, value)
  return result
}
const cases: [string, unknown[]][] = [
  ["checkoutUrl", ["wrk_fixture", 20, "https://example.test", "https://example.test"]],
  ["sessionUrl", ["wrk_fixture", "https://example.test"]],
  ["receipt.download", ["wrk_fixture", "pi_fixture"]],
  ["payment.list", ["wrk_fixture"]],
  ["enroll", ["wrk_fixture"]],
  ["cancelWaitlist", ["wrk_fixture"]],
  ["setUseBalance", [form({ useBalance: "true" })]],
  ["billing.redeemCoupon", [form({ code: "BUILDATHON" })]],
  ["billing.reload", [form({})]],
]
test.each(cases)("member cannot bypass administrator UI through %s", async (name, args) => {
  const initial = sqlite.query("SELECT * FROM billing").all()
  for (const action of actions.get(name)!) {
    const result = await action(...args).catch((error: unknown) => error)
    const message =
      result instanceof Error ? result.message : result instanceof Response ? (await result.json()).error : undefined
    expect(message).toBe("Action not allowed. Ask your workspace admin to perform this action.")
  }
  expect(calls).toEqual([])
  expect(sqlite.query("SELECT * FROM billing").all()).toEqual(initial)
})
test.each(cases)("administrator retains access to %s", async (name, args) => {
  role = "admin"
  for (const action of actions.get(name)!) {
    const result = await action(...args)
    if (result instanceof Response) expect((await result.json())?.error).toBeUndefined()
    else expect(result).toBeDefined()
  }
  if (name === "setUseBalance")
    expect(sqlite.query("SELECT subscription FROM billing").get()).toEqual({ subscription: '{"useBalance":1}' })
  if (name === "cancelWaitlist")
    expect(sqlite.query("SELECT subscription_plan FROM billing").get()).toEqual({ subscription_plan: null })
})
