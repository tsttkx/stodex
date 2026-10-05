import { afterAll, beforeAll, expect, mock, test } from "bun:test"
import { z } from "zod"

let User: typeof import("../src/user").User
beforeAll(async () => {
  await mock.module("@opencode-ai/console-resource", () => ({
    Resource: { Database: { host: "unused.invalid", username: "fixture", password: "fixture" }, ZEN_LITE_PRICE: {} },
  }))
  User = (await import("../src/user")).User
})
afterAll(() => mock.restore())

test.each([NaN, Infinity, -1, 0.5, 2147483648])(
  "user API rejects invalid monthly limit %s before side effects",
  (monthlyLimit) => {
    expect(() => User.invite({ email: "test@example.test", role: "member", monthlyLimit })).toThrow(z.ZodError)
    expect(() => User.update({ id: "usr_fixture", role: "member", monthlyLimit })).toThrow(z.ZodError)
  },
)
