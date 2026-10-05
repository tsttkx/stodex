import { afterAll, beforeAll, beforeEach, expect, mock, spyOn, test } from "bun:test"
import { AsyncLocalStorage } from "node:async_hooks"
import { Actor } from "@opencode-ai/console-core/actor.js"

const requests = new AsyncLocalStorage<{ request: Request; response: { headers: Headers } }>()
let Referral: typeof import("@opencode-ai/console-core/referral.js").Referral
let cookie: typeof import("../src/lib/referral-invite")
beforeAll(async () => {
  mock.module("@opencode-ai/console-resource", () => ({ Resource: { ZEN_LITE_PRICE: {} } }))
  mock.module("solid-js/web", () => ({ getRequestEvent: () => requests.getStore() }))
  Referral = (await import("@opencode-ai/console-core/referral.js")).Referral
  cookie = await import("../src/lib/referral-invite")
})
beforeEach(() => mock.restore())
afterAll(() => mock.restore())

async function create(value = "oc_referral=ABCD123456") {
  const event = {
    request: new Request("https://console.example.test", { headers: { cookie: value } }),
    response: { headers: new Headers({ "set-cookie": "session=retained; HttpOnly" }) },
  }
  await requests.run(event, () =>
    Actor.provide("account", { accountID: "acc_invitee", email: "invitee@example.test" }, () =>
      cookie.createReferralFromCookie(),
    ),
  )
  return event.response.headers.getSetCookie()
}
test("successful referral creation clears only the referral cookie", async () => {
  const createFromAccount = spyOn(Referral, "createFromAccount").mockResolvedValue(undefined)
  expect(await create()).toEqual(["session=retained; HttpOnly", cookie.clearReferralCookie()])
  expect(createFromAccount).toHaveBeenCalledWith({ accountID: "acc_invitee", referralCode: "ABCD123456" })
})
test("transient failure preserves the referral cookie so checkout can retry", async () => {
  spyOn(Referral, "createFromAccount").mockRejectedValue(new Error("fixture database unavailable"))
  spyOn(console, "error").mockImplementation(() => undefined)
  expect(await create()).toEqual(["session=retained; HttpOnly"])
})
test("a request without a referral cookie never calls the database", async () => {
  const createFromAccount = spyOn(Referral, "createFromAccount").mockResolvedValue(undefined)
  expect(await create("session=retained")).toEqual(["session=retained; HttpOnly"])
  expect(createFromAccount).not.toHaveBeenCalled()
})
