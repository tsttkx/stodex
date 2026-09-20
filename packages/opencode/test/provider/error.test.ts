import { expect, test } from "bun:test"
import { APICallError } from "ai"
import { ProviderV2 } from "@opencode-ai/core/provider"
import { ProviderError } from "@/provider/error"

test.each([
  [{ error: { message: "The model is unavailable" } }, "The model is unavailable"],
  [{ error: "Invalid credentials" }, "Invalid credentials"],
  [{ message: "Account disabled", error: { message: "Details" } }, "Account disabled"],
  [{ message: { invalid: true }, error: { message: "Nested message" } }, "Nested message"],
])("provider HTTP errors extract a readable message from %j", (body, message) => {
  const result = ProviderError.parseAPICallError({
    providerID: ProviderV2.ID.make("test"),
    error: new APICallError({
      message: "Bad Request",
      url: "http://127.0.0.1/unused",
      requestBodyValues: {},
      statusCode: 400,
      responseBody: JSON.stringify(body),
    }),
  })
  expect(result.message).toBe(`Bad Request: ${message}`)
  expect(result.responseBody).toBe(JSON.stringify(body))
})
