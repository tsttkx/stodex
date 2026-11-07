import { describe, expect, test } from "bun:test"
import { createServer } from "node:http"
import { createStodexClient } from "@stodex-ai/sdk/v2/client"
import { isDefaultSessionTitle, loadWebSessionTitle, taskTitle } from "./web-session-title"

async function fixture(reply: (request: Request) => Response) {
  const server = createServer(async (incoming, outgoing) => {
    outgoing.setHeader("access-control-allow-origin", "*")
    outgoing.setHeader("access-control-allow-headers", "*")
    if (incoming.method === "OPTIONS") {
      outgoing.writeHead(204).end()
      return
    }
    const response = reply(new Request(`http://127.0.0.1${incoming.url}`))
    outgoing.writeHead(response.status, { "content-type": "application/json", "access-control-allow-origin": "*" })
    outgoing.end(await response.text())
  })
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  const address = server.address()
  if (!address || typeof address === "string") throw new Error("Missing test server address")
  return {
    client: createStodexClient({ baseUrl: `http://127.0.0.1:${address.port}` }),
    [Symbol.dispose]() {
      server.closeAllConnections()
      server.close()
    },
  }
}

describe("Web task titles", () => {
  test("only replaces generated placeholders and preserves meaningful titles", () => {
    expect(isDefaultSessionTitle("New session - 2026-10-06T05:54:58.981Z")).toBe(true)
    expect(isDefaultSessionTitle("Child session - 2026-10-06T05:54:58.981Z")).toBe(true)
    expect(isDefaultSessionTitle("New session")).toBe(true)
    expect(isDefaultSessionTitle(" ")).toBe(true)
    expect(isDefaultSessionTitle("New session migration for billing")).toBe(false)
    expect(isDefaultSessionTitle("订单系统修复")).toBe(false)
    expect(isDefaultSessionTitle("New session", "New session")).toBe(false)
    expect(isDefaultSessionTitle("New session", "Other title")).toBe(true)
    expect(isDefaultSessionTitle("New session", { title: "New session" })).toBe(true)
    expect(isDefaultSessionTitle(undefined)).toBe(true)
    for (const title of ["hi", "Hi!", "hello", "你好", "Respond to greeting"]) {
      expect(isDefaultSessionTitle(title)).toBe(true)
      expect(isDefaultSessionTitle(title, title)).toBe(false)
    }
  })

  test("normalizes whitespace and truncates without splitting surrogate pairs", () => {
    expect(taskTitle("  修复订单\n\t分页  ")).toBe("修复订单 分页")
    expect(taskTitle("🧪".repeat(121))).toBe("🧪".repeat(117) + "...")
    expect(taskTitle("a".repeat(120))).toHaveLength(120)
  })

  test("reads earliest user input after control events, never the newest transcript page", async () => {
    const requests: URL[] = []
    using server = await fixture((request) => {
      const url = new URL(request.url)
      requests.push(url)
      return Response.json(
        url.searchParams.has("cursor")
          ? { data: [{ type: "user", text: "实现订单幂等接口" }], cursor: { next: "later" } }
          : {
              data: [
                { type: "model-switched" },
                { type: "user", text: "Background task done", metadata: { taskNotification: true } },
              ],
              cursor: { next: "second" },
            },
      )
    })
    expect(await loadWebSessionTitle(server.client, { id: "session" })).toBe("实现订单幂等接口")
    expect(requests).toHaveLength(2)
    expect(requests[0].searchParams.get("order")).toBe("asc")
    expect(requests[0].searchParams.get("limit")).toBe("20")
    expect(requests[1].searchParams.get("cursor")).toBe("second")
    expect(requests[1].searchParams.has("order")).toBe(false)
  })

  test("attachment-only prompts use their actual filename", async () => {
    using server = await fixture(() =>
      Response.json({ data: [{ type: "user", text: "", files: [{ name: "方案.png" }] }], cursor: {} }),
    )
    expect(await loadWebSessionTitle(server.client, { id: "session" })).toBe("方案.png")
  })

  test("skips greetings across pages and uses the first actual task", async () => {
    using server = await fixture((request) => Response.json(
      new URL(request.url).searchParams.has("cursor")
        ? { data: [{ type: "user", text: "检查订单接口重复扣款" }], cursor: {} }
        : { data: [{ type: "user", text: "hi" }, { type: "user", text: "你好！" }], cursor: { next: "task" } },
    ))
    expect(await loadWebSessionTitle(server.client, { id: "session" })).toBe("检查订单接口重复扣款")
  })

  test("keeps greeting-only chats unnamed without using assistant replies as their task", async () => {
    using server = await fixture(() => Response.json({
      data: [{ type: "user", text: "hi" }, { type: "assistant", text: "What can I do for you?" }], cursor: {},
    }))
    expect(await loadWebSessionTitle(server.client, { id: "session" })).toBe("")
    expect(taskTitle("你好！")).toBe("")
    expect(taskTitle("/exit")).toBe("")
    expect(taskTitle("hi，帮我检查登录错误")).toBe("hi，帮我检查登录错误")
  })

  test("legacy absence can fall back without swallowing server errors", async () => {
    using missing = await fixture(() => Response.json({ _tag: "SessionNotFoundError" }, { status: 404 }))
    expect(await loadWebSessionTitle(missing.client, { id: "session" })).toBe("")
    using failed = await fixture(() => Response.json({ error: "offline" }, { status: 503 }))
    await expect(loadWebSessionTitle(failed.client, { id: "session" })).rejects.toEqual({ error: "offline" })
  })
})
