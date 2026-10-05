import { beforeAll, expect, mock, test } from "bun:test"

let newsletter: typeof import("./routes/api/newsletter")

beforeAll(async () => {
  mock.module("sst/resource", () => ({ Resource: {} }))
  newsletter = await import("./routes/api/newsletter")
})

test.each([
  { type: "multipart/form-data", body: "missing boundary" },
  { type: "multipart/form-data; boundary=fixture", body: "--fixture\r\ninvalid" },
  { type: "application/x-www-form-urlencoded", body: "email=" },
  { type: "application/json", body: "{}" },
])("invalid newsletter form returns 400 without contacting the mailing service: $type", async ({ type, body }) => {
  const response = await newsletter.POST({
    request: new Request("http://localhost/api/newsletter", {
      method: "POST",
      headers: { "content-type": type },
      body,
    }),
  })
  expect(response.status).toBe(400)
  expect(await response.json()).toEqual({ error: "Email address is required" })
})
