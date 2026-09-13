import { expect, test } from "bun:test"
import { feature } from "bun:bundle"
import { AxiosHeaders } from "axios"
import { randomUUID } from "node:crypto"
import {
  decodeWebFetchText,
  getResponseContentType,
  getWithPermittedRedirects,
  isPermittedRedirect,
} from "../src-claude/tools/WebFetchTool/utils"
import { WebSearchTool } from "../src-claude/tools/WebSearchTool/WebSearchTool"
import type { ToolProgress } from "../src-claude/Tool"
import type { WebSearchProgress } from "../src-claude/types/tools"
import { getQueuedCommandAttachments } from "../src-claude/utils/attachments"
import "../src-claude/stodex/runtime"

test("AxiosHeaders and normalized records keep actual content type values", () => {
  expect(getResponseContentType(new AxiosHeaders({ "Content-Type": "text/html; charset=utf-8" }))).toBe(
    "text/html; charset=utf-8",
  )
  expect(getResponseContentType({ "content-type": "application/pdf" })).toBe("application/pdf")
  expect(getResponseContentType({ "content-type": ["text/markdown"] })).toBe("text/markdown")
})

test.each(
  [undefined, null, false, true, 10, [], ["text/html", "application/json"], new AxiosHeaders()].map((value) => ({
    value,
  })),
)("unsupported or ambiguous content types never reach string consumers: %j", (entry) => {
  expect(getResponseContentType({ "content-type": entry.value })).toBe("")
})

test("the actual WebFetch HTML boundary uses host Markdown conversion and counts converted bytes", async () => {
  const html =
    '<html><head><style>SECRET_STYLE</style><script>SECRET_SCRIPT</script></head><body><h1>Title</h1><p>正文 &amp; <a href="https://example.test/source">source</a></p><ul><li>First</li></ul><pre><code>const value = 1</code></pre></body></html>'
  const result = await decodeWebFetchText(
    Buffer.from(html),
    getResponseContentType(new AxiosHeaders({ "Content-Type": "text/html; charset=utf-8" })),
  )
  expect(result.content).toContain("# Title")
  expect(result.content).toContain("正文 & [source](https://example.test/source)")
  expect(result.content).toMatch(/-\s+First/)
  expect(result.content).toContain("```\nconst value = 1\n```")
  expect(result.content).not.toMatch(/SECRET_STYLE|SECRET_SCRIPT|<h1>|<body>/)
  expect(result.bytes).toBe(Buffer.byteLength(result.content))
})

test.each(["text/plain", "text/markdown", "application/json", ""])(
  "non-HTML %s content preserves text and raw byte accounting",
  async (contentType) => {
    const raw = Buffer.from("正文\n<h1>Literal source</h1>")
    expect(await decodeWebFetchText(raw, contentType)).toEqual({ content: raw.toString("utf-8"), bytes: raw.length })
    expect(await decodeWebFetchText(Buffer.alloc(0), contentType)).toEqual({ content: "", bytes: 0 })
  },
)

test("real HTTP responses preserve permitted redirects and return unapproved redirects for review", async () => {
  const requests: string[] = []
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      requests.push(new URL(request.url).pathname)
      if (new URL(request.url).pathname === "/redirect")
        return new Response(null, { status: 302, headers: { Location: "/body" } })
      return new Response("Local fixture", { headers: { "Content-Type": "text/plain" } })
    },
  })
  const url = `http://127.0.0.1:${server.port}/redirect`
  try {
    const denied = await getWithPermittedRedirects(url, new AbortController().signal, () => false)
    expect(denied).toEqual({
      type: "redirect",
      originalUrl: url,
      redirectUrl: `http://127.0.0.1:${server.port}/body`,
      statusCode: 302,
    })
    expect(requests).toEqual(["/redirect"])
    const response = await getWithPermittedRedirects(url, new AbortController().signal, isPermittedRedirect)
    if ("type" in response) throw new Error("Expected fetched response")
    expect(getResponseContentType(response.headers)).toBe("text/plain")
    expect(Buffer.from(response.data).toString()).toBe("Local fixture")
    expect(requests).toEqual(["/redirect", "/redirect", "/body"])
    expect(isPermittedRedirect(url, "https://example.test/body")).toBe(false)
  } finally {
    await server.stop(true)
  }
})

test("WebSearch progress retains its precise query and result contracts", () => {
  const progress: ToolProgress<WebSearchProgress>[] = [
    { toolUseID: "query", data: { type: "query_update", query: "fixture query" } },
    { toolUseID: "results", data: { type: "search_results_received", query: "fixture query", resultCount: 2 } },
  ]
  expect(progress.map((event) => event.data)).toEqual([
    { type: "query_update", query: "fixture query" },
    { type: "search_results_received", query: "fixture query", resultCount: 2 },
  ])
  const result = WebSearchTool.mapToolResultToToolResultBlockParam(
    {
      query: "fixture query",
      durationSeconds: 0.1,
      results: [
        { tool_use_id: "search", content: [{ title: "Source", url: "https://example.test/source" }] },
        "Summary",
      ],
    },
    "call",
  )
  expect(result.content).toContain("https://example.test/source")
  expect(result.content).toContain("Summary")
  expect(result.content).toContain("include the sources")
})

test("disabled experimental services remain absent while ordinary queued attachments survive", async () => {
  expect(feature("EXPERIMENTAL_SKILL_SEARCH") ? true : false).toBe(false)
  expect(feature("HISTORY_SNIP") ? true : false).toBe(false)
  expect(feature("KAIROS") ? true : false).toBe(false)
  const userId = randomUUID()
  const taskId = randomUUID()
  const result = await getQueuedCommandAttachments([
    { mode: "prompt", value: "Continue ordinary work", uuid: userId },
    { mode: "task-notification", value: "Agent finished", uuid: taskId, isMeta: true },
  ])
  expect(result).toMatchObject([
    { type: "queued_command", source_uuid: userId, prompt: "Continue ordinary work", commandMode: "prompt" },
    {
      type: "queued_command",
      source_uuid: taskId,
      prompt: "Agent finished",
      commandMode: "task-notification",
      isMeta: true,
    },
  ])
})
