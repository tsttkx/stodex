import { fetch } from "bun"
import { afterEach, expect, test } from "bun:test"
import { createStodexClient, type Session } from "@stodex-ai/sdk/v2/client"
import { loadSessionV2Page } from "./session-v2-history"

// HappyDOM replaces Response; Bun.serve requires Bun's native response constructor.
const NativeResponse = (await fetch("data:,")).constructor as typeof Response

const servers: ReturnType<typeof Bun.serve>[] = []
afterEach(() => servers.splice(0).forEach((server) => server.stop(true)))
const session: Session = {
  id: "ses_history",
  slug: "history",
  projectID: "project",
  directory: "/project",
  title: "History",
  version: "1",
  time: { created: 1, updated: 1 },
}

test("shared native history aborts both in-flight legacy and projected requests before paging", async () => {
  const reached = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const requests: string[] = []
  const client = serve(async (request) => {
    requests.push(new URL(request.url).pathname)
    if (requests.length === 2) reached.resolve()
    await release.promise
    return response(new URL(request.url).pathname.startsWith("/api/") ? { data: [], cursor: { next: "older" } } : [])
  })
  const controller = new AbortController()
  const failed = loadSessionV2Page(client, session, 200, undefined, controller.signal).then(
    () => false,
    () => true,
  )
  await reached.promise
  controller.abort()
  expect(await failed).toBe(true)
  release.resolve()
  expect(requests).toEqual(expect.arrayContaining(["/session/ses_history/message", "/api/session/ses_history/message"]))
  expect(requests).toHaveLength(2)
})

test("shared native history rejects a repeated native cursor instead of requesting indefinitely", async () => {
  const cursors: (string | null)[] = []
  const client = serve((request) => {
    const url = new URL(request.url)
    if (!url.pathname.startsWith("/api/")) return response([])
    cursors.push(url.searchParams.get("cursor"))
    return response({
      data: [{ type: "user", id: `msg_${cursors.length}`, text: "History", time: { created: cursors.length } }],
      cursor: { next: "repeated" },
    })
  })
  await expect(loadSessionV2Page(client, session, 200)).rejects.toThrow("cursor did not advance")
  expect(cursors).toEqual([null, "repeated"])
})

test("shared native history retains the legacy page when the native session does not exist", async () => {
  const client = serve((request) =>
    new URL(request.url).pathname.startsWith("/api/")
      ? response({ _tag: "SessionNotFoundError" }, { status: 404 })
      : response([
          {
            info: {
              id: "msg_legacy",
              sessionID: session.id,
              role: "user",
              time: { created: 1 },
              agent: "general",
              model: { providerID: "provider", modelID: "model" },
            },
            parts: [],
          },
        ]),
  )
  const result = await loadSessionV2Page(client, session, 200)
  expect(result.items.map((message) => message.info.id)).toEqual(["msg_legacy"])
  expect(result.cursor).toBeUndefined()
})

function serve(fetch: (request: Request) => Response | Promise<Response>) {
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: (request) => (request.method === "OPTIONS" ? response(null) : fetch(request)),
  })
  servers.push(server)
  return createStodexClient({ baseUrl: server.url.toString() })
}

function response(data: unknown, init?: ResponseInit) {
  return NativeResponse.json(data, {
    ...init,
    headers: {
      "access-control-allow-origin": "*",
      "access-control-allow-headers": "*",
      "access-control-allow-methods": "GET, OPTIONS",
      "access-control-expose-headers": "x-next-cursor",
      ...init?.headers,
    },
  })
}
