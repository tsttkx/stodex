import { expect, test } from "bun:test"
import { bootstrap } from "../src-ink/bootstrap"
import { createOpencodeClient } from "@opencode-ai/sdk/v2"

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
