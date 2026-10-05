import { afterAll, beforeAll, beforeEach, expect, mock, test } from "bun:test"
import { sqlite, database } from "../../core/test/fixture/billing-actions"
import type { Actor } from "@opencode-ai/console-core/actor.js"
const actions = new Map<string, (form: FormData) => Promise<unknown>>()
let identity: "anonymous" | "foreign" | "member" | "admin" = "admin"

beforeAll(async () => {
  await mock.module("@opencode-ai/console-resource", () => ({
    Resource: { Database: { host: "unused.invalid", username: "fixture", password: "fixture" }, ZEN_LITE_PRICE: {} },
  }))
  await mock.module("drizzle-orm/planetscale-serverless", () => ({ drizzle: () => database }))
  await mock.module("../src/context/auth", () => ({
    getActor: async (workspaceID: string): Promise<Actor.Info> => {
      if (identity === "anonymous") throw new Error("Login required")
      if (identity === "foreign" || workspaceID !== "wrk_fixture") throw new Error("Workspace access denied")
      return {
        type: "user",
        properties: { workspaceID, userID: "usr_fixture", accountID: "acc_fixture", role: identity },
      }
    },
  }))
  await mock.module("@solidjs/router", () => ({
    action: (callback: (form: FormData) => Promise<unknown>, name: string) => {
      actions.set(name, callback)
      return callback
    },
    query: (callback: unknown) => callback,
    json: (value: unknown) => Response.json(value),
    A: () => null,
    useParams: () => ({}),
    createAsync: () => undefined,
    useSubmission: () => ({}),
    useAction: () => undefined,
  }))
  await import("../src/routes/workspace/[id]/billing/reload-section")
  await import("../src/routes/workspace/[id]/billing/monthly-limit-section")
})
beforeEach(() => {
  identity = "admin"
  sqlite.exec(
    "DELETE FROM billing; INSERT INTO billing (id, workspace_id, balance, reload, reload_amount, reload_trigger, monthly_limit) VALUES ('bil_fixture', 'wrk_fixture', 100, 0, 20, 5, 50)",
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
function state() {
  return sqlite.query("SELECT reload, reload_amount, reload_trigger, monthly_limit FROM billing").get()
}

test.each(["anonymous", "foreign", "member"] as const)(
  "%s cannot update another or unauthorized workspace billing",
  async (role) => {
    identity = role
    const initial = state()
    const reload = await actions.get("billing.setReload")!(
      form({ reload: "true", reloadAmount: "30", reloadTrigger: "10" }),
    ).catch((error: unknown) => error)
    const limit = await actions.get("billing.setMonthlyLimit")!(form({ limit: "100" })).catch((error: unknown) => error)
    expect(reload).toBeInstanceOf(Error)
    expect(limit).toBeInstanceOf(Error)
    expect(state()).toEqual(initial)
  },
)
test("an administrator can update reload settings and the monthly limit", async () => {
  await actions.get("billing.setReload")!(form({ reload: "true", reloadAmount: "30", reloadTrigger: "10" }))
  await actions.get("billing.setMonthlyLimit")!(form({ limit: "100" }))
  expect(state()).toEqual({ reload: 1, reload_amount: 30, reload_trigger: 10, monthly_limit: 100 })
})
test("disabling reload keeps the saved amounts", async () => {
  await actions.get("billing.setReload")!(form({ reload: "false" }))
  expect(state()).toEqual({ reload: 0, reload_amount: 20, reload_trigger: 5, monthly_limit: 50 })
})
test.each(["NaN", "Infinity", "15junk", "15.5", "-1", "2147483648", " "])(
  "invalid integer %s does not change billing settings",
  async (value) => {
    const initial = state()
    for (const field of ["reloadAmount", "reloadTrigger"]) {
      expect(
        await actions.get("billing.setReload")!(
          form({ reload: "true", reloadAmount: "30", reloadTrigger: "10", [field]: value }),
        ),
      ).toMatchObject({ error: expect.any(String) })
    }
    expect(await actions.get("billing.setMonthlyLimit")!(form({ limit: value }))).toMatchObject({
      error: expect.any(String),
    })
    expect(state()).toEqual(initial)
  },
)
test("zero monthly limit retains unlimited spending semantics", async () => {
  await actions.get("billing.setMonthlyLimit")!(form({ limit: "0" }))
  expect(state()).toMatchObject({ monthly_limit: 0 })
})
