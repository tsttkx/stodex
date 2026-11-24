import { expect, test } from "bun:test"
import { pageVisualizationHtml, pageVisualizationRequest } from "./library-page-visualization"

test("normalizes an HTML document wrapped in a Markdown fence", () => {
  const html = pageVisualizationHtml('\uFEFF## Visualization\r\n\r\n```HTML\r\n<!DOCTYPE html>\r\n<HTML lang="zh-CN"><HEAD>' +
    '<meta charset="gb2312"><meta http-equiv="Content-Type" content="text/html; charset=gb2312">' +
    '<title>进度预览</title><style>button{color:blue}</style></HEAD><BODY><button>下一步</button>' +
    '<script>document.querySelector("button").onclick = () => { document.title = "完成" }</script></BODY></HTML>\r\n```')

  expect(html?.startsWith('<!doctype html>\n<html lang="zh-CN"><head><meta charset="utf-8">')).toBe(true)
  expect(html).not.toContain("gb2312")
  expect(html).toContain("<style>button{color:blue}</style>")
  expect(html).toContain("<button>下一步</button>")
  expect(html).toContain('<script>document.querySelector("button").onclick = () => { document.title = "完成" }</script>')
})

test("accepts a raw document and rejects prose, fragments, and truncated HTML", () => {
  expect(pageVisualizationHtml("<html><body><main>完成</main></body></html>")).toContain("<main>完成</main>")
  for (const output of [
    "这里是一张交互图表。",
    "<button>下一步</button>",
    "```html\n<button>下一步</button>\n```",
    "<html><body><main>未完成</main></body>",
    "示例代码如下。\n<html><body><main>完成</main></body></html>",
    "<html><body><main>完成</main></body></html>\n说明文字。",
  ]) expect(pageVisualizationHtml(output)).toBeUndefined()
})

test("adds the offline marker and resource policy before any visual content", () => {
  const source = `<html><head>
    <meta http-equiv="refresh" content="0; url=https://outside.test/">
    <meta http-equiv="Content-Security-Policy" content="default-src *">
    <base href="https://outside.test/">
    <link rel="preconnect" href="https://outside.test/">
    <script src="vendor.js"></script>
    <style>button { color: blue }</style>
    </head><body><a href="https://outside.test/">外部</a><a href="#demo">跳转</a>
    <button id="demo" onclick="this.textContent='完成'">开始</button></body></html>`
  const result = pageVisualizationHtml(source)!
  const document = new DOMParser().parseFromString(result, "text/html")
  const policy = document.head.querySelector<HTMLMetaElement>('meta[http-equiv="Content-Security-Policy"]')!
  expect(document.head.firstElementChild?.getAttribute("charset")).toBe("utf-8")
  expect(document.head.firstElementChild?.nextElementSibling).toBe(policy)
  expect(document.head.querySelector('meta[name="stodex-visualization"]')?.getAttribute("content")).toBe("offline")
  expect(document.head.querySelector('meta[name="viewport"]')?.getAttribute("content")).toBe("width=device-width, initial-scale=1")
  expect(policy.content).toContain("script-src 'unsafe-inline'")
  expect(policy.content).toContain("img-src data: blob:")
  expect(policy.content).toContain("connect-src 'none'")
  expect(policy.content).toContain("form-action 'none'")
  expect(policy.content).not.toMatch(/\bhttps?:/)
  expect(document.querySelector("base, link, script[src], meta[http-equiv='refresh']")).toBeNull()
  expect(Array.from(document.querySelectorAll("a")).map((link) => link.getAttribute("href"))).toEqual([null, "#demo"])
  expect(document.querySelector("button")?.getAttribute("onclick")).toBe("this.textContent='完成'")
  expect(pageVisualizationHtml(result)).toBe(result)
})

test("keeps the original request in the standalone visualization prompt", () => {
  const request = "生成可切换的月度收支图。\n按钮放在图表下方。"
  const prompt = pageVisualizationRequest(request)
  expect(prompt).toContain("work offline")
  expect(prompt).toContain("## Visualization")
  expect(prompt).toContain("fenced html code block")
  expect(prompt.endsWith(`\n\n${request}`)).toBe(true)
})
