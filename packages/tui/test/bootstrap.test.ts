import { expect, test } from "bun:test"
import { bootstrap, loadBootstrapCore } from "../src-ink/bootstrap"
import { createOpencodeClient } from "@opencode-ai/sdk/v2"

test("targeted bootstrap reads child ownership before status without requesting the full list", async () => {
  const children = Promise.withResolvers<void>()
  const requested = Promise.withResolvers<void>()
  const target = { id: "ses_root", slug: "root", projectID: "project", directory: "D:/project", title: "Root", version: "1", time: { created: 1, updated: 1 } }
  const child = { ...target, id: "ses_child", parentID: target.id }
  const requests: string[] = []
  const queries: URLSearchParams[] = []
  const server = Bun.serve({ port: 0, async fetch(request) {
    const pathname = new URL(request.url).pathname
    requests.push(pathname)
    if (pathname.endsWith("/children")) {
      queries.push(new URL(request.url).searchParams)
      requested.resolve()
      await children.promise
      return Response.json([child])
    }
    if (pathname === "/session/status") return Response.json({ [child.id]: { type: "busy" } })
    if (pathname === "/config/providers") return Response.json({ providers: [], default: {} })
    return Response.json([])
  } })
  try {
    const core = loadBootstrapCore(createOpencodeClient({ baseUrl: server.url.toString() }), undefined, undefined, target)
    await requested.promise
    expect(requests).not.toContain("/session/status")
    children.resolve()
    const loaded = await core
    expect(loaded[2].data).toEqual([target, child])
    expect(loaded[3].data).toEqual({ [child.id]: { type: "busy" } })
    expect(requests).not.toContain("/session")
    expect(queries[0]?.get("includeForkTranscript")).toBe("false")
  } finally {
    children.resolve()
    server.stop(true)
  }
})

test("bootstrap prioritizes core data and loads skills independently of slow MCP commands", async () => {
  const providers = Promise.withResolvers<void>()
  const requested = Promise.withResolvers<void>()
  const commands = Promise.withResolvers<void>()
  const activity = Promise.withResolvers<void>()
  const requests: URL[] = []
  const server = Bun.serve({
    port: 0,
    async fetch(request) {
      const url = new URL(request.url)
      requests.push(url)
      if (url.pathname === "/config/providers") {
        requested.resolve()
        await providers.promise
        return Response.json({ providers: [], default: {} })
      }
      if (url.pathname === "/command") {
        await commands.promise
        return Response.json([])
      }
      if (url.pathname === "/session/recent-activity") {
        await activity.promise
        return Response.json([{ sessionID: "recent", prompt: "First real prompt" }])
      }
      if (url.pathname === "/api/skill") return Response.json({ location: {}, data: [] })
      return Response.json(url.pathname === "/session/status" ? {} : [])
    },
  })
  try {
    const load = bootstrap(createOpencodeClient({ baseUrl: server.url.toString() }))
    await requested.promise
    expect(requests.some((url) => ["/command", "/api/skill", "/session/recent-activity"].includes(url.pathname))).toBe(false)
    providers.resolve()
    const core = await load.core
    expect(core[0].data?.providers).toEqual([])
    expect(requests.find((url) => url.pathname === "/session")?.searchParams.get("includeForkTranscript")).toBe("false")
    expect((await load.skills).data?.data).toEqual([])
    activity.resolve()
    expect((await load.recentActivity).data).toEqual([{ sessionID: "recent", prompt: "First real prompt" }])
    commands.resolve()
    expect((await load.commands).data).toEqual([])
  } finally {
    providers.resolve()
    commands.resolve()
    activity.resolve()
    server.stop(true)
  }
})
