import { expect, test } from "bun:test"
import { cliErrorMessage, errorData, errorFormat, errorMessage } from "../src-ink/public/util/error"

test("CLI formatting terminates a self-referencing transport error", () => {
  const error = new Error("transport failure")
  error.cause = { body: error }
  expect(cliErrorMessage(error)).toBeUndefined()
  expect(errorMessage(error)).toBe("transport failure")
})

test("CLI formatting keeps a tagged message through a mutual cause cycle", () => {
  const outer = Object.assign(new Error("outer failure"), { _tag: "CliError" })
  const inner = new Error("inner failure", { cause: { body: outer } })
  outer.cause = { body: inner }
  expect(cliErrorMessage(outer)).toBe("outer failure")
})

test("transport formatting preserves recognized nested errors", () => {
  expect(
    cliErrorMessage(
      new Error("transport", { cause: { body: { _tag: "AccountServiceError", message: "Sign in again" } } }),
    ),
  ).toBe("Sign in again")
})

test("null-prototype errors preserve their diagnostic fields", () => {
  const error = Object.assign(Object.create(null), { reason: "missing entry" })
  expect(errorMessage(error)).toContain("missing entry")
  expect(errorData(error)).toMatchObject({ reason: "missing entry", message: expect.stringContaining("missing entry") })
})

test("nested null-prototype error data does not crash logging", () => {
  const error = { metadata: Object.assign(Object.create(null), { reason: "missing entry" }) }
  expect(errorData(error)).toMatchObject({ metadata: expect.stringContaining("missing entry") })
})

test("error formatting always returns text for non-JSON values", () => {
  expect(typeof errorFormat({ toJSON: () => undefined })).toBe("string")
})

test("error formatting preserves ordinary primitive and custom string messages", () => {
  expect(errorMessage("failure")).toBe("failure")
  expect(errorMessage(null)).toBe("null")
  expect(errorMessage({ toString: () => "custom failure" })).toBe("custom failure")
})
