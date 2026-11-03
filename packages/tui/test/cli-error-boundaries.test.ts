import { expect, test } from "bun:test"
import { ConfigErrorV1 } from "@stodex-ai/core/v1/config/error"
import { wrapClientError } from "../../sdk/js/src/error-interceptor"
import { cliErrorMessage, errorData, errorFormat, errorMessage } from "../src-ink/public/util/error"
import { AbortError, isAbortError } from "../src-claude/utils/errors"

test("abort detection preserves SDK error identity through the narrow export", async () => {
  const { APIUserAbortError } = await import("@anthropic-ai/sdk")
  const error = new APIUserAbortError()
  error.name = "minified-sdk-error"
  expect(isAbortError(error)).toBe(true)
  expect(isAbortError(new AbortError())).toBe(true)
  expect(isAbortError(new DOMException("cancelled", "AbortError"))).toBe(true)
  expect(isAbortError(new Error("ordinary failure"))).toBe(false)
  expect(isAbortError({ name: "AbortError" })).toBe(false)
})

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

test.each(["wrapped", "direct"] as const)("CLI formatting preserves %s config issues without a summary message", kind => {
  const invalid = new ConfigErrorV1.InvalidError({
    path: "D:/fixture/stodex.json",
    issues: [{ path: ["models", "0", "effort", "0"], message: "Invalid effort value" }],
  }, { cause: { config: { apiKey: "SECRET_CONFIG_SENTINEL" } } })
  const error = kind === "direct" ? invalid : wrapClientError(
    { ...invalid.toObject(), diagnostics: { apiKey: "SECRET_CONFIG_SENTINEL" } },
    new Response(null, { status: 400 }), new Request("http://fixture.test/config/providers"), { throwOnError: true },
  )
  const message = cliErrorMessage(error)
  expect(message).toBe("Configuration is invalid at D:/fixture/stodex.json\n↳ Invalid effort value models.0.effort.0")
  expect(message).not.toContain("SECRET_CONFIG_SENTINEL")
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
