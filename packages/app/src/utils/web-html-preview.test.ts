import { expect, test } from "bun:test"
import { prepareHtmlPreview } from "./web-html-preview"

test("standalone HTML preserves interactive scripts and Unicode without reading files", async () => {
  const reads: string[] = []
  const result = await prepareHtmlPreview(
    '<base href="https://other.test"><h1>鹈鹕骑行</h1><button onclick="this.textContent=\'晴天\'">天气</button><script>window.count=1</script>',
    "demo.html",
    "D:/project",
    async (path) => {
      reads.push(path)
      throw new Error(path)
    },
  )
  const document = new DOMParser().parseFromString(result, "text/html")
  expect(document.querySelector("base")).toBeNull()
  expect(document.querySelector("h1")?.textContent).toBe("鹈鹕骑行")
  expect(document.querySelector("button")?.getAttribute("onclick")).toContain("晴天")
  expect(document.querySelector("script")?.textContent).toBe("window.count=1")
  expect(reads).toEqual([])
})

test("marked AI visualization does not read workspace files and reasserts its offline policy", async () => {
  const reads: string[] = []
  const result = await prepareHtmlPreview(
    '<meta name="stodex-visualization" content="offline"><link rel="stylesheet" href="styles.css">' +
      '<img src="images/photo.png"><img src="data:image/png;base64,aW1hZ2U=">' +
      '<style>button{background:url(styles/local.svg)}</style><button onclick="this.textContent=1">原值</button>',
    ".stodex/workspace/assets/asset/chart.html",
    "D:/project",
    async (path) => {
      reads.push(path)
      throw new Error(path)
    },
  )
  expect(reads).toEqual([])
  expect(result).toContain("default-src 'none'")
  expect(result).toContain('onclick="this.textContent=1"')
  expect(result).toContain('src="data:image/png;base64,aW1hZ2U="')
  expect(await prepareHtmlPreview(result, "chart.html", "D:/project", async () => {
    throw new Error("An offline visualization must not read project assets")
  })).toBe(result)
})

test("relative CSS and CSS image URLs resolve through the workspace file reader", async () => {
  const reads: string[] = []
  const result = await prepareHtmlPreview(
    '<link rel="stylesheet" href="css/theme.css"><img src="images/photo.png">',
    "docs/demo.html",
    "D:/project",
    async (path) => {
      reads.push(path)
      if (path === "docs/css/theme.css") return { content: 'body{background:url("../images/photo.png")}' }
      if (path === "docs/images/photo.png") return { content: "aW1hZ2U=", encoding: "base64", mimeType: "image/png" }
      throw new Error(path)
    },
  )
  const document = new DOMParser().parseFromString(result, "text/html")
  const stylesheet = decodeURIComponent(document.querySelector("link")!.getAttribute("href")!)
  expect(stylesheet).toContain('body{background:url("data:image/png;base64,aW1hZ2U=")}')
  expect(document.querySelector("img")!.getAttribute("src")).toBe("data:image/png;base64,aW1hZ2U=")
  expect(reads.filter((path) => path === "docs/images/photo.png")).toHaveLength(1)
})

test("remote and embedded assets stay remote or embedded, without workspace reads", async () => {
  const result = await prepareHtmlPreview(
    '<link rel="stylesheet" href="https://example.test/theme.css"><img src="data:image/png;base64,aW1hZ2U="><style>body{background:url(https://example.test/bg.png)}</style>',
    "demo.html",
    "D:/project",
    async () => {
      throw new Error("Unexpected read")
    },
  )
  expect(result).toContain('href="https://example.test/theme.css"')
  expect(result).toContain("url(https://example.test/bg.png)")
  expect(result).toContain('src="data:image/png;base64,aW1hZ2U="')
})

test("preview asset escapes and read failures reject explicitly", async () => {
  const reads: string[] = []
  await expect(
    prepareHtmlPreview('<script src="../../private.js"></script>', "docs/demo.html", "D:/project", async (path) => {
      reads.push(path)
      return { content: "" }
    }),
  ).rejects.toThrow("Cannot preview asset")
  expect(reads).toEqual([])
  await expect(
    prepareHtmlPreview('<img src="missing.png">', "demo.html", "D:/project", async () => {
      throw new Error("File unavailable")
    }),
  ).rejects.toThrow("File unavailable")
})

test("circular CSS asset references fail instead of leaving a loading ring forever", async () => {
  await expect(
    prepareHtmlPreview('<link rel="stylesheet" href="loop.css">', "demo.html", "D:/project", async () => ({
      content: "@import url(loop.css);",
    })),
  ).rejects.toThrow("Circular preview asset")
})

test("parallel CSS roots cannot deadlock by importing each other", async () => {
  await expect(
    prepareHtmlPreview(
      '<link rel="stylesheet" href="a.css"><link rel="stylesheet" href="b.css">',
      "demo.html",
      "D:/project",
      async (path) => ({ content: `@import url(${path === "a.css" ? "b.css" : "a.css"});` }),
    ),
  ).rejects.toThrow("Circular preview asset")
})
