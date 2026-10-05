import { expect, test } from "bun:test"
import { createOpencodeClient } from "../src/v2/client"

test.each(["text/html", "text/html; charset=utf-8", "TEXT/HTML; charset=UTF-8"])(
  "reports an unsupported server for HTML responses: %s",
  async (contentType) => {
    using server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: () =>
        new Response("<!doctype html><title>Unsupported API</title>", { headers: { "content-type": contentType } }),
    })
    const client = createOpencodeClient({ baseUrl: server.url.toString() })
    await expect(client.session.list()).rejects.toThrow("Request is not supported by this version")
  },
)

test("JSON responses with charset still decode normally", async () => {
  using server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: () => new Response("[]", { headers: { "content-type": "application/json; charset=utf-8" } }),
  })
  const client = createOpencodeClient({ baseUrl: server.url.toString() })
  expect((await client.session.list()).data).toEqual([])
})
