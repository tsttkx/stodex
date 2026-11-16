import { expect, test } from "@playwright/test"
import { base64Encode } from "@stodex-ai/core/util/encode"
import { fixture } from "../smoke/session-timeline.fixture"
import { session, sessionID } from "../performance/timeline-stability/fixture"
import { mockStodexServer } from "../utils/mock-server"

test.beforeEach(async ({ page }) => {
  await page.addInitScript((server) => {
    localStorage.setItem("stodex.global.dat:server", JSON.stringify({ list: [server] }))
  }, fixture.serverKey)
  await mockStodexServer(page, {
    sessions: [session()], directory: session().directory,
    project: fixture.project, provider: fixture.provider, pageMessages: () => ({ items: [] }),
  })
  await page.addInitScript(() =>
    localStorage.setItem("stodex.global.dat:language", JSON.stringify({ locale: "zh" })))
})

for (const viewport of [{ width: 1440, height: 900 }, { width: 390, height: 844 }]) {
  test(`@ lists real folders before files and inserts a folder at ${viewport.width}px`, async ({ page }) => {
    await page.setViewportSize(viewport)
    let release!: () => void
    const listing = new Promise<void>(resolve => { release = resolve })
    let searches = 0
    await page.route(url => url.pathname === "/find/file", route => {
      searches++
      return route.fulfill({ json: ["old-result.txt"] })
    })
    await page.route(url => url.pathname === "/file", async route => {
      await listing
      return route.fulfill({ json: [
        { name: "README.md", path: "README.md", type: "file" },
        { name: "资料", path: "资料", type: "directory" },
        { name: "empty", path: "empty", type: "directory" },
      ] })
    })
    await page.goto(`/server/${base64Encode(fixture.serverKey)}/session/${sessionID}`)
    const editor = page.locator('[data-component="prompt-input"]')
    await expect(editor).toHaveAttribute("contenteditable", "true")
    await editor.fill("@")
    const popup = page.locator(".prompt-mention-popover")
    await expect(popup.getByRole("status")).toHaveText("加载中")
    await expect(popup.getByText("没有匹配的结果")).toHaveCount(0)
    await expect(popup.getByRole("button")).toHaveCount(0)
    release()
    await expect(popup.getByRole("button")).toHaveCount(3)
    await expect(popup.getByRole("button").first()).toHaveAttribute("data-at-path", "empty/")
    await expect(popup.getByRole("button").nth(1)).toHaveAttribute("data-at-path", "资料/")
    await expect(popup).toBeInViewport()
    expect(await popup.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1)
    expect(searches).toBe(0)
    await page.screenshot({ path: test.info().outputPath(`mention-${viewport.width}.png`) })
    await editor.press("Enter")
    await expect(editor.locator('[data-type="file"]')).toHaveAttribute("data-path", "empty/")
    await expect(popup).toHaveCount(0)
  })
}

test("@ keeps keyboard navigation inside a scrollable folder list", async ({ page }) => {
  await page.route(url => url.pathname === "/file", route => route.fulfill({
    json: Array.from({ length: 24 }, (_, i) => ({ name: `folder-${String(i).padStart(2, "0")}`,
      path: `folder-${String(i).padStart(2, "0")}`, type: "directory" })),
  }))
  await page.goto(`/server/${base64Encode(fixture.serverKey)}/session/${sessionID}`)
  const editor = page.locator('[data-component="prompt-input"]')
  await expect(editor).toHaveAttribute("contenteditable", "true")
  await editor.fill("@")
  const popup = page.locator(".prompt-mention-popover")
  await expect(popup.getByRole("button")).toHaveCount(24)
  for (let i = 0; i < 15; i++) await editor.press("ArrowDown")
  await expect(popup.locator('[data-active]')).toHaveAttribute("data-at-path", "folder-15/")
  await expect(popup.locator('[data-active]')).toBeInViewport()
  expect(await popup.locator(".prompt-mention-results").evaluate(el => el.scrollTop)).toBeGreaterThan(0)
  await editor.press("Tab")
  await expect(editor.locator('[data-type="file"]')).toHaveAttribute("data-path", "folder-15/")
})

test("@ reports a directory failure and can load a subsequent query", async ({ page }) => {
  let failed = true
  await page.route(url => url.pathname === "/file", route => failed
    ? route.fulfill({ status: 500, json: { message: "Directory unavailable" } })
    : route.fulfill({ json: [{ name: "new", path: "new", type: "directory" }] }))
  await page.route(url => url.pathname === "/find/file", route => route.fulfill({ json: [] }))
  await page.goto(`/server/${base64Encode(fixture.serverKey)}/session/${sessionID}`)
  const editor = page.locator('[data-component="prompt-input"]')
  await expect(editor).toHaveAttribute("contenteditable", "true")
  await editor.fill("@")
  const popup = page.locator(".prompt-mention-popover")
  await expect(popup.getByRole("alert")).toBeVisible()
  await expect(popup.getByText("没有匹配的结果")).toHaveCount(0)
  failed = false
  await editor.fill("@new")
  await expect(popup.getByRole("button")).toHaveAttribute("data-at-path", "new/")
  await expect(popup.getByRole("alert")).toHaveCount(0)
})

test("@ browses a nested Windows-style path without scanning the workspace", async ({ page }) => {
  const paths: string[] = []
  await page.route(url => url.pathname === "/file", route => {
    paths.push(new URL(route.request().url()).searchParams.get("path") ?? "")
    return route.fulfill({ json: [
      { name: "empty", path: "src\\empty\\", type: "directory" },
      { name: "index.ts", path: "src\\index.ts", type: "file" },
    ] })
  })
  let searches = 0
  await page.route(url => url.pathname === "/find/file", route => {
    searches++
    return route.fulfill({ json: [] })
  })
  await page.goto(`/server/${base64Encode(fixture.serverKey)}/session/${sessionID}`)
  const editor = page.locator('[data-component="prompt-input"]')
  await expect(editor).toHaveAttribute("contenteditable", "true")
  await editor.fill("@src\\")
  const popup = page.locator(".prompt-mention-popover")
  await expect(popup.getByRole("button").first()).toHaveAttribute("data-at-path", "src/empty/")
  expect(paths).toContain("src/")
  expect(searches).toBe(0)
  await editor.press("Enter")
  await expect(editor.locator('[data-type="file"]')).toHaveAttribute("data-path", "src/empty/")
})
