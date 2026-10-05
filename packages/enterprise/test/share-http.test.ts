import { expect, test } from "bun:test"
import { Share } from "../src/core/share"
import { GET, POST, DELETE } from "../src/routes/api/[...path]"

const event = (path: string, init?: RequestInit) =>
  ({
    request: new Request(`http://127.0.0.1/api${path}`, init),
  }) as Parameters<typeof GET>[0]

test("shared data cannot be served from a cache after its owner removes the share", async () => {
  const created = await POST(
    event("/share", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ sessionID: `test_http_${crypto.randomUUID()}` }),
    }),
  )
  expect(created.status).toBe(200)
  const share = (await created.json()) as Pick<Share.Info, "id" | "secret">
  await Share.sync({ share, data: [{ type: "session_diff", data: [] }] })
  const visible = await GET(event(`/share/${share.id}/data`))
  expect(visible.status).toBe(200)
  expect((await visible.json()) as Share.Data[]).toEqual([{ type: "session_diff", data: [] }])
  const removed = await DELETE(
    event(`/share/${share.id}`, {
      method: "DELETE",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ secret: share.secret }),
    }),
  )
  expect(removed.status).toBe(200)
  const missing = await GET(event(`/share/${share.id}/data`))
  expect(missing.status).toBe(404)
  expect(visible.headers.get("cache-control")).toBe("no-store")
  expect(missing.headers.get("cache-control")).toBe("no-store")
})

test("missing shared data returns a non-cacheable 404", async () => {
  const response = await GET(event(`/share/test_absent_${crypto.randomUUID()}/data`))
  expect(response.status).toBe(404)
  expect(response.headers.get("cache-control")).toBe("no-store")
  expect((await response.json()) as { error: string }).toEqual({ error: "Share not found" })
})

test("a lost successful DELETE acknowledgement can be retried through the actual handler", async () => {
  const share = await Share.create({ sessionID: `test_http_delete_retry_${crypto.randomUUID()}` })
  const request = () =>
    event(`/share/${share.id}`, {
      method: "DELETE",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ secret: share.secret }),
    })
  expect((await DELETE(request())).status).toBe(200)
  expect((await DELETE(request())).status).toBe(200)
  expect((await GET(event(`/share/${share.id}/data`))).status).toBe(404)
  const fresh = await Share.create({ sessionID: share.sessionID })
  expect((await DELETE(request())).status).toBe(500)
  expect(await Share.get(fresh.id)).toEqual(fresh)
  await Share.remove(fresh)
})
