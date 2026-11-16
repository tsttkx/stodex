import { expect, test, type Page } from "@playwright/test"
import { base64Encode } from "@stodex-ai/core/util/encode"
import { fixture } from "../smoke/session-timeline.fixture"
import { mockStodexServer } from "../utils/mock-server"
import {
  session,
  sessionID,
  userMessage,
  assistantMessage,
  textPart,
  toolPart,
  directory,
} from "../performance/timeline-stability/fixture"

const diff = (file: string, text: string) => ({
  file,
  additions: 1,
  deletions: 1,
  status: "modified" as const,
  patch: `--- a/${file}\n+++ b/${file}\n@@ -1 +1 @@\n-old\n+${text}\n`,
})
const oldDiffs = [diff("src/first.ts", "historical-first"), diff("src/second.ts", "historical-second")]
const latestDiff = diff("src/first.ts", "latest-first")

async function setup(page: Page, plainFiles = false, external: false | "summary" | "shell" = false) {
  const externalPath = "C:/Users/PC/Downloads/已审核-三级模拟卷（模板版）.md"
  const current = session({
    title: "资源链接与变更验收",
    ...(external === "summary" ? { summary: { additions: 1, deletions: 1, files: 1, diffs: [diff(externalPath, "document")] } } : {}),
  })
  await mockStodexServer(page.context(), {
    sessions: [current],
    directory,
    project: { ...fixture.project, vcs: undefined },
    provider: fixture.provider,
    findFiles: ({ query }) => query === "same.md" ? ["a/same.md", "b/same.md"] : !external && query === "已审核-三级模拟卷（模板版）.md" ? ["docs/已审核-三级模拟卷（模板版）.md"] : [],
    fileList: () =>
      ["docs/notes.md", "docs/report.pdf", "docs/已审核-三级模拟卷（模板版）.md"].map((path) => ({
        name: path.split("/").at(-1),
        path,
        absolute: `${directory}/${path}`,
        type: "file",
        ignored: false,
      })),
    fileContent: () => ({ type: "text", content: "这是本地文件的真实预览内容。" }),
    pageMessages: () => ({
      items: [
        userMessage(undefined, { summary: { diffs: oldDiffs } }),
        assistantMessage([
          ...(external === "shell" ? [toolPart("prt_shell_document", "bash", "completed", { command: `python convert_tpl.py '${externalPath.replaceAll("/", "\\")}'` })] : []),
          textPart(
            "prt_resource_links",
            plainFiles
              ? "已重新压缩并生成：\n\n- `已审核-三级模拟卷（模板版）.md`：416KB，29 张图。\n- `missing.md` 和 `same.md` 不应生成错误链接。\n\n保留 `int` 和 `obj.value`。\n\n```text\n已审核-三级模拟卷（模板版）.md\n```" + (external ? `\n\n完整路径：\`${externalPath.replaceAll("/", "\\")}\`` : "")
              : "已调整完成：\n\n- [详细题解](./docs/notes.md)：保留正文说明。\n- [PDF 题面](./docs/report.pdf)：范围已修改。\n- [`题解.md`](./docs/notes.md)：416KB。\n\n请[点击这里完成验证](https://www.npmjs.com/package/stodex-ai)，完成后告诉我。\n\n| 目录 | 说明 |\n| --- | --- |\n| [nct_media](D:/project/nct_media) | 图片目录 |\n| [nct_review_text3](./nct_review_text3) | 文本目录 |",
          ),
        ]),
        userMessage([{ id: "prt_next_user", type: "text", text: "继续调整文件" }], {
          id: "msg_2000_user",
          created: 1700000010000,
          summary: { diffs: [latestDiff] },
        }),
        assistantMessage([textPart("prt_latest_reply", "已调整文件。")], {
          id: "msg_2001_assistant",
          parentID: "msg_2000_user",
          created: 1700000011000,
        }),
      ],
    }),
  })
  await page.route("https://www.npmjs.com/favicon.ico?stodex-preview=1", (route) =>
    route.fulfill({
      contentType: "image/svg+xml",
      body: '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16"><rect width="16" height="16" rx="2" fill="#d00"/><path d="M4 13V3h8v10h-3V6H7v7" fill="white"/></svg>',
    }),
  )
  await page.route("https://www.npmjs.com/package/stodex-ai", (route) =>
    route.fulfill({ contentType: "text/html", body: "<title>Resource target</title>Resource target" }),
  )
  await page.addInitScript((server) => {
    localStorage.setItem("stodex.global.dat:server", JSON.stringify({ list: [server] }))
    localStorage.setItem("settings.v3", JSON.stringify({ general: { newLayoutDesigns: true } }))
    localStorage.setItem("stodex.global.dat:language", JSON.stringify({ locale: "zh" }))
  }, fixture.serverKey)
  await page.goto(`/server/${base64Encode(fixture.serverKey)}/session/${sessionID}`)
  await expect(page.locator(".web-edit-summary")).toHaveCount(2)
}

test.use({ viewport: { width: 1440, height: 1000 } })

test("local directory targets without an open action stay plain text while files remain interactive", async ({ page }) => {
  await setup(page)
  for (const name of ["nct_media", "nct_review_text3"]) {
    const cell = page.getByRole("cell", { name, exact: true })
    await expect(cell).toBeVisible()
    await expect(cell.locator("a, button, [role=button]")).toHaveCount(0)
    await expect(cell).not.toHaveCSS("cursor", "pointer")
    await expect(cell).not.toHaveCSS("color", "rgb(36, 91, 196)")
  }
  await page.getByRole("button", { name: "详细题解", exact: true }).click()
  await expect(page.getByRole("tabpanel", { name: "notes.md" })).toContainText("真实预览内容")
})

test("inline code stays in the prose without gray chips and fenced code retains its panel", async ({ page }) => {
  await setup(page, true)
  for (const name of ["int", "obj.value", "missing.md", "same.md"]) {
    const code = page.locator('[data-component="markdown"] :not(pre) > code').filter({ hasText: new RegExp(`^${name.replaceAll(".", "\\.")}$`) })
    await expect(code).toHaveCount(1)
    await expect(code).toHaveCSS("background-color", "rgba(0, 0, 0, 0)")
    await expect(code).toHaveCSS("padding", "0px")
    await expect(code).toHaveCSS("border-radius", "0px")
  }
  await expect(page.locator('[data-component="markdown-code"]')).toBeVisible()
  await expect(page.locator('[data-component="markdown-code"]')).not.toHaveCSS("background-color", "rgba(0, 0, 0, 0)")
})

for (const source of ["summary", "shell"] as const) test(`recorded Downloads document resolves from ${source} when project search cannot find it`, async ({ page }) => {
  await setup(page, true, source)
  const requests: string[] = []
  await page.route(url => url.pathname === "/file" || url.pathname === "/file/content", async route => {
    const url = new URL(route.request().url())
    requests.push(url.search)
    expect(url.searchParams.get("directory")).toBe("C:/Users/PC/Downloads")
    if (url.pathname === "/file") return route.fulfill({ json: [{ name: "已审核-三级模拟卷（模板版）.md", path: "已审核-三级模拟卷（模板版）.md", absolute: "C:/Users/PC/Downloads/已审核-三级模拟卷（模板版）.md", type: "file", ignored: false }] })
    expect(url.searchParams.get("path")).toBe("已审核-三级模拟卷（模板版）.md")
    return route.fulfill({ json: { type: "text", content: "Downloads 文档预览已读取" } })
  })
  const link = page.getByRole("button", { name: "已审核-三级模拟卷（模板版）.md", exact: true })
  await expect(link).toHaveCSS("color", "rgb(36, 91, 196)")
  await expect(page.getByRole("button", { name: "C:\\Users\\PC\\Downloads\\已审核-三级模拟卷（模板版）.md", exact: true })).toHaveCSS("color", "rgb(36, 91, 196)")
  await link.hover()
  await expect(page.getByRole("tooltip")).toContainText("C:/Users/PC/Downloads/")
  await link.click()
  await expect(page.getByRole("tabpanel")).toContainText("Downloads 文档预览已读取")
  expect(requests).toHaveLength(2)
})

for (const missing of [false, true]) {
  test(`preview reads content alongside directory validation, missing=${missing}`, async ({ page }) => {
    await setup(page)
    const release = Promise.withResolvers<void>()
    let listed = 0
    let read = 0
    await page.route(url => url.pathname === "/file", async route => {
      listed++
      await release.promise
      if (missing) return route.fulfill({ json: [] })
      return route.fallback()
    })
    await page.route(url => url.pathname === "/file/content", async route => {
      read++
      await release.promise
      return route.fallback()
    })
    const link = page.getByRole("button", { name: "详细题解", exact: true })
    await link.click()
    try {
      await expect.poll(() => listed).toBe(1)
      // Neither response has arrived. Both independent reads must already be in flight.
      await expect.poll(() => read, { timeout: 1500 }).toBe(1)
      await expect(page.getByText("这是本地文件的真实预览内容。", { exact: true })).toHaveCount(0)
    } finally { release.resolve() }
    if (missing) {
      await expect(page.getByRole("tabpanel", { name: "notes.md" }).getByRole("alert")).toBeVisible()
      await expect(page.getByText("这是本地文件的真实预览内容。", { exact: true })).toHaveCount(0)
      return
    }
    await expect(page.getByRole("tabpanel", { name: "notes.md" })).toContainText("真实预览内容")
    await link.click()
    await expect(page.getByRole("tabpanel", { name: "notes.md" })).toContainText("真实预览内容")
    expect({ listed, read }).toEqual({ listed: 1, read: 1 })
  })
}

test("bare document filenames become verified blue links, not gray code chips", async ({ page }) => {
  await setup(page, true)
  for (const reload of [false, true]) {
    if (reload) await page.reload()
    const link = page.getByRole("button", { name: "已审核-三级模拟卷（模板版）.md", exact: true })
    await expect(link).toHaveCSS("color", "rgb(36, 91, 196)")
    await expect(link.locator("code")).toHaveCSS("color", "rgb(36, 91, 196)")
    await expect(link.locator("code")).toHaveCSS("background-color", "rgba(0, 0, 0, 0)")
    await link.hover()
    await expect(page.locator(".web-file-path-tooltip")).toHaveText(`${directory}/docs/已审核-三级模拟卷（模板版）.md`)
    await link.click()
    await expect(page.getByRole("tabpanel", { name: "已审核-三级模拟卷（模板版）.md" })).toContainText("真实预览内容")
    await expect(page.getByRole("button", { name: "missing.md", exact: true })).toHaveCount(0)
    await expect(page.getByRole("button", { name: "same.md", exact: true })).toHaveCount(0)
    await expect(page.locator('[data-component="markdown"] code').filter({ hasText: /^int$/ })).toBeVisible()
    await expect(page.locator('[data-component="markdown"] pre code').filter({ hasText: "已审核-三级模拟卷" })).toBeVisible()
  }
  await page.screenshot({ path: ".tmp/bare-file-reference.png" })
})

test("blue resource links show reference previews and remain actionable", async ({ page, context }) => {
  await setup(page)
  const local = page.getByRole("button", { name: "详细题解", exact: true })
  await expect(local).toHaveCSS("color", "rgb(36, 91, 196)")
  await expect(local.locator("svg")).toBeVisible()
  await local.hover()
  const tip = page.locator(".web-file-path-tooltip")
  await expect(tip).toHaveText(`${directory}/docs/notes.md`)
  await expect(tip).toHaveCSS("background-color", "rgb(32, 33, 35)")
  await expect(local).toHaveCSS("text-decoration-line", "underline")
  await page.screenshot({ path: ".tmp/resource-local-hover.png" })
  await local.click()
  await expect(page.getByRole("tabpanel", { name: "notes.md" })).toContainText("真实预览内容")
  const web = page.getByRole("link", { name: "点击这里完成验证", exact: true })
  await expect(web).toHaveCSS("color", "rgb(36, 91, 196)")
  await web.hover()
  const popup = page.locator(".web-link-preview")
  await expect(popup).toContainText("www.npmjs.com")
  await expect(popup.locator("img")).toBeVisible()
  await expect.poll(() => popup.locator("img").evaluate((image: HTMLImageElement) => image.naturalWidth)).toBe(16)
  await expect(popup).toHaveCSS("border-radius", "14px")
  await popup.hover()
  await expect(popup).toBeVisible()
  await page.screenshot({ path: ".tmp/resource-web-hover.png" })
  const opened = context.waitForEvent("page")
  await popup.getByRole("link", { name: "打开", exact: true }).click()
  const target = await opened
  await expect(target).toHaveURL("https://www.npmjs.com/package/stodex-ai")
  await target.close()
  await page.mouse.move(5, 5)
  await expect(popup).toBeHidden()
  await page.keyboard.press("Tab")
  await web.focus()
  await expect(popup).toBeVisible()
  await local.focus()
  await expect(tip).toBeVisible()
  await local.press("Enter")
  await expect(page.getByRole("tabpanel", { name: "notes.md" })).toContainText("真实预览内容")
  await expect(page.getByRole("button", { name: "题解.md", exact: true }).locator("code")).toBeVisible()
  await expect(page.getByRole("button", { name: "题解.md", exact: true }).locator("code")).toHaveCSS("background-color", "rgba(0, 0, 0, 0)")
})

test("historical change cards select the matching turn and file in the sidebar", async ({ page }) => {
  await setup(page)
  const cards = page.locator(".web-edit-summary")
  await cards
    .first()
    .getByRole("button", { name: /second.ts/ })
    .click()
  const review = page.locator('[data-component="web-review-panel"]')
  await expect(review.getByRole("button", { name: "变更范围", exact: true })).toContainText("所选轮次")
  await expect(review.locator('.web-review-file[data-file="src/second.ts"] diffs-container')).toContainText(
    "historical-second",
  )
  await expect(review.locator("diffs-container")).not.toContainText(["latest-first"])
  await page.screenshot({ path: ".tmp/resource-historical-diff.png" })
  await cards.last().locator(".web-edit-summary-main").click()
  await expect(review.locator('.web-review-file[data-file="src/first.ts"] diffs-container')).toContainText(
    "latest-first",
  )
  await expect(review.locator('.web-review-file[data-file="src/second.ts"]')).toHaveCount(0)
  await cards.first().getByRole("button", { name: "查看变更", exact: true }).focus()
  await cards.first().getByRole("button", { name: "查看变更", exact: true }).press("Enter")
  await expect(review.locator('.web-review-file[data-file="src/first.ts"] diffs-container')).toContainText(
    "historical-first",
  )
  await expect(review.locator('.web-review-file[data-file="src/second.ts"]')).toBeVisible()
})

test("previews fit narrow screens and reduced motion without moving the text", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  await page.emulateMedia({ reducedMotion: "reduce" })
  await setup(page)
  const link = page.getByRole("link", { name: "点击这里完成验证", exact: true })
  await link.scrollIntoViewIfNeeded()
  const before = await link.boundingBox()
  await link.hover()
  const popup = page.locator(".web-link-preview")
  await expect(popup).toBeVisible()
  await expect(popup).toHaveCSS("animation-name", "none")
  const bounds = (await popup.boundingBox())!
  expect(bounds.x).toBeGreaterThanOrEqual(0)
  expect(bounds.x + bounds.width).toBeLessThanOrEqual(390)
  expect(await link.boundingBox()).toEqual(before)
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
  await page.screenshot({ path: ".tmp/resource-mobile-hover.png" })
})
