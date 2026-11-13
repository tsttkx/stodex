import { expect, test } from "@playwright/test"
import { createServer } from "node:http"
import { once } from "node:events"
import { spawn } from "node:child_process"
import { createInterface } from "node:readline"
import { resolve } from "node:path"
import { base64Encode } from "@stodex-ai/core/util/encode"
import { fixture } from "../smoke/session-timeline.fixture"
import { assistantMessage, session, project, userMessage } from "../performance/timeline-stability/fixture"
import { mockStodexServer } from "../utils/mock-server"

for (const width of [1600, 1036, 640])
  test(`draft browser sidebar fills its column and closes cleanly at ${width}px`, async ({ page }, info) => {
    await page.setViewportSize({ width: 1600, height: 1000 })
    const host = session()
    await mockStodexServer(page, {
      provider: fixture.provider,
      directory: host.directory,
      project: project(),
      sessions: [host],
      pageMessages: () => ({ items: [] }),
    })
    await page.addInitScript((server) => {
      localStorage.setItem("settings.v3", JSON.stringify({ general: { newLayoutDesigns: true } }))
      localStorage.setItem("stodex.global.dat:server", JSON.stringify({ list: [server] }))
      localStorage.setItem("stodex.global.dat:language", JSON.stringify({ locale: "en" }))
    }, fixture.serverKey)
    await page.goto(`/server/${base64Encode(fixture.serverKey)}/session/${host.id}`)
    await expect(page.locator('[data-component="prompt-input"]')).toBeVisible()
    await page.locator(".web-sidebar-actions").getByRole("button", { name: "New session", exact: true }).click()
    await expect(page).toHaveURL(/\/new-session\?draftId=/)
    await page.setViewportSize({ width, height: width === 1036 ? 600 : 1000 })
    const start = await page.evaluate(() => performance.now())
    await page
      .locator('[data-component="web-session-header"]')
      .getByRole("button", { name: "New tab", exact: true })
      .click()
    const sidebar = page.locator(".web-browser-sidebar")
    await expect(sidebar).toBeVisible()
    const header = page.locator(".web-draft-workbench-header")
    await expect(header.getByRole("tab", { name: "Browser", exact: true })).toBeVisible()
    const metrics = await sidebar.evaluate((element) => {
      const box = element.getBoundingClientRect()
      const content = document.querySelector(".web-main div.relative:has(> main)")!.getBoundingClientRect()
      const composer = document.querySelector('[data-component="prompt-input"]')!.getBoundingClientRect()
      return {
        panel: { top: box.top, bottom: box.bottom, left: box.left },
        content: { top: content.top, bottom: content.bottom },
        composerRight: composer.right,
        ready: performance.now(),
      }
    })
    await info.attach("draft-sidebar-metrics", {
      body: JSON.stringify({ ...metrics, elapsed: metrics.ready - start }),
      contentType: "application/json",
    })
    await page.screenshot({ path: info.outputPath("draft-browser-sidebar.png") })
    expect(Math.abs(metrics.panel.bottom - metrics.content.bottom)).toBeLessThanOrEqual(1)
    expect(Math.abs(metrics.panel.top - metrics.content.top)).toBeLessThanOrEqual(1)
    if (width >= 768) expect(metrics.composerRight).toBeLessThanOrEqual(metrics.panel.left + 1)
    await expect(page.locator('[data-component="new-session-workspace"]')).toHaveCSS("flex-wrap", "nowrap")
    expect((await page.locator('[data-component="new-session-workspace"]').boundingBox())!.height).toBeLessThanOrEqual(
      52,
    )
    if (width >= 768) await expect(page.locator('[data-component="session-new-composer"]')).toBeInViewport({ ratio: 1 })
    await header.getByRole("button", { name: "Close tab", exact: true }).click()
    await expect(sidebar).toHaveCount(0)
    await expect(page.locator('[data-component="prompt-input"]')).toBeVisible()
  })

function editedTurn() {
  const diff = { file: "notes.txt", additions: 1, deletions: 0, patch: "@@ -0,0 +1 @@\n+notes\n" }
  return { items: [userMessage(undefined, { summary: { diffs: [diff] } }), assistantMessage()] }
}

test("workbench menu opens a browser tab and rejects non-web addresses", async ({ page }) => {
  await page.setViewportSize({ width: 1600, height: 1000 })
  const host = session()
  await mockStodexServer(page, {
    provider: fixture.provider,
    directory: host.directory,
    project: project(),
    sessions: [host],
    pageMessages: editedTurn,
  })
  await page.addInitScript((server) => {
    localStorage.setItem("settings.v3", JSON.stringify({ general: { newLayoutDesigns: true } }))
    localStorage.setItem("stodex.global.dat:server", JSON.stringify({ list: [server] }))
    localStorage.setItem("stodex.global.dat:language", JSON.stringify({ locale: "en" }))
  }, fixture.serverKey)
  const driver = spawn(process.execPath, [resolve("../stodex/src/server/sidebar-browser-driver.cjs")], {
    stdio: ["pipe", "pipe", "inherit"],
    windowsHide: true,
  })
  const lines = createInterface({ input: driver.stdout })
  try {
    await page.routeWebSocket("**/native/browser", (socket) => {
      const write = (action: unknown) => driver.stdin.write(JSON.stringify({ tab: "test", action }) + "\n")
      lines.on("line", (line) => {
        const packet = JSON.parse(line)
        if (packet.frame) socket.send(Buffer.from(packet.frame, "base64"))
        if (packet.notice) socket.send(JSON.stringify(packet.notice))
      })
      socket.onMessage((data) => write(JSON.parse(String(data))))
      write({ type: "open" })
    })
    await page.goto(`/server/${base64Encode(fixture.serverKey)}/session/${host.id}`)
    await page.locator('[data-component="prompt-input"]').waitFor()
    const newTab = page
      .locator('[data-component="web-session-header"]')
      .getByRole("button", { name: "New tab", exact: true })
    await newTab.click()
    const header = page.locator(".web-workbench-header")
    await expect(newTab).toBeHidden()
    await header.getByRole("button", { name: "Add to workbench" }).click()
    await page.getByRole("menuitem", { name: "Browser", exact: true }).click()
    await expect(header.getByRole("tab", { name: /Browser/ })).toHaveCount(2)
    const browser = page.locator('[data-component="web-browser-tab"]:visible')
    await browser.getByRole("textbox", { name: "Address" }).fill("javascript:alert(1)")
    await browser.getByRole("button", { name: "Go", exact: true }).click()
    await expect(browser.getByRole("alert")).toBeVisible()
    const site = createServer((req, res) => {
      res.setHeader("Content-Type", "text/html; charset=utf-8")
      res.setHeader("X-Frame-Options", "DENY")
      res.end(
        req.url === "/result"
          ? "<title>Result article</title><h1>Result</h1>"
          : '<title>Search results</title><style>*{margin:0}a{display:block;width:200px;height:80px}</style><a href="/result" target="_blank">Read result</a>',
      )
    })
    site.listen(0, "127.0.0.1")
    await once(site, "listening")
    const address = site.address()
    if (!address || typeof address === "string") throw new Error("Missing test server")
    const url = "http://127.0.0.1:" + address.port
    try {
      const count = page.context().pages().length
      const field = browser.getByRole("textbox", { name: "Address" })
      await field.fill(url)
      await field.press("Enter")
      await expect(header.getByRole("tab", { name: /Search results/ })).toBeVisible()
      await browser.locator("canvas").click({ position: { x: 35, y: 22 } })
      await expect(header.getByRole("tab", { name: /Result article/ })).toBeVisible()
      await browser.getByRole("button", { name: "More options" }).click()
      await expect(browser.getByRole("button", { name: "Copy link", exact: true })).toBeEnabled()
      await browser.getByRole("button", { name: "More options" }).click()
      expect(page.context().pages()).toHaveLength(count)
      await field.focus()
      await expect(field).toHaveValue(url + "/result")
      await browser.getByRole("button", { name: "Back", exact: true }).click()
      await expect(header.getByRole("tab", { name: /Search results/ })).toBeVisible()
      await page.locator(".web-edit-summary-main").click()
      await expect(header.getByRole("tab", { name: /Changes/ })).toHaveAttribute("aria-selected", "true")
      await header.getByRole("tab", { name: /Search results/ }).click()
      await expect(browser.locator("canvas")).toBeVisible()
    } finally {
      site.closeAllConnections()
      site.close()
    }
  } finally {
    driver.stdin.end()
    lines.close()
  }
})

test("terminals share one horizontal workbench row and survive content switches", async ({ page }) => {
  await page.setViewportSize({ width: 1600, height: 1000 })
  const host = session()
  const created: string[] = []
  const removed: string[] = []
  const connections: string[] = []
  await mockStodexServer(page, {
    provider: fixture.provider,
    directory: host.directory,
    project: project(),
    sessions: [host],
    pageMessages: editedTurn,
  })
  await page.addInitScript((server) => {
    localStorage.setItem("settings.v3", JSON.stringify({ general: { newLayoutDesigns: true } }))
    localStorage.setItem("stodex.global.dat:server", JSON.stringify({ list: [server] }))
    localStorage.setItem("stodex.global.dat:language", JSON.stringify({ locale: "en" }))
  }, fixture.serverKey)
  await page.route("**/pty", (route) => {
    if (route.request().method() !== "POST") return route.fulfill({ json: [] })
    const id = `pty_horizontal_${created.length + 1}`
    created.push(id)
    return route.fulfill({ json: { id, title: `Shell ${created.length}` } })
  })
  await page.route(/\/pty\/pty_horizontal_\d+(?:\?.*)?$/, (route) => {
    if (route.request().method() === "DELETE") removed.push(new URL(route.request().url()).pathname.split("/").at(-1)!)
    return route.fulfill({ json: {} })
  })
  await page.route("**/pty/*/connect-token*", (route) => route.fulfill({ json: { ticket: "horizontal-ticket" } }))
  await page.routeWebSocket(/\/pty\/pty_horizontal_\d+\/connect/, (ws) => {
    connections.push(ws.url())
    ws.send("Terminal ready\r\n")
  })
  const href = `/server/${base64Encode(fixture.serverKey)}/session/${host.id}`
  await page.goto(href)
  await page.locator('[data-component="prompt-input"]').waitFor()
  await page
    .locator('[data-component="web-session-header"]')
    .getByRole("button", { name: "New tab", exact: true })
    .click()
  const header = page.locator(".web-workbench-header")
  const add = header.getByRole("button", { name: "Add to workbench" })
  await add.click()
  await page.getByRole("menuitem", { name: /Terminal/ }).click()
  const shell = header.getByRole("tab", { name: /Shell 1/ })
  const terminal = page.locator('[data-component="terminal"]')
  await expect(shell).toHaveAttribute("aria-selected", "true")
  await expect(terminal).toBeVisible()
  await expect.poll(() => connections.length).toBe(1)
  await expect(page.locator('#terminal-panel [role="tablist"]')).toHaveCount(0)
  expect((await terminal.boundingBox())!.height).toBeGreaterThan(500)
  await terminal.evaluate((element) => element.setAttribute("data-test-retained", "original"))
  await page.locator(".web-edit-summary-main").click()
  await expect(header.getByRole("tab", { name: /Changes/ })).toHaveAttribute("aria-selected", "true")
  await expect(terminal).toBeHidden()
  await shell.click()
  await expect(terminal).toHaveAttribute("data-test-retained", "original")
  expect(connections).toHaveLength(1)
  expect(removed).toHaveLength(0)
  await page.keyboard.press("Control+Backquote")
  await expect(terminal).toBeHidden()
  await page.keyboard.press("Control+Backquote")
  await expect(terminal).toHaveAttribute("data-test-retained", "original")
  await add.click()
  await page.getByRole("menuitem", { name: /Terminal/ }).click()
  const second = header.getByRole("tab", { name: /Shell 2/ })
  await expect(second).toHaveAttribute("aria-selected", "true")
  await add.click()
  await page.getByRole("menuitem", { name: "Browser", exact: true }).click()
  await expect(page.locator('[data-component="web-browser-tab"]:visible')).toBeVisible()
  await page.setViewportSize({ width: 1100, height: 900 })
  const row = await header
    .getByRole("tab")
    .evaluateAll((elements) => elements.map((element) => element.getBoundingClientRect().top))
  expect(row.length).toBeGreaterThanOrEqual(4)
  expect(Math.max(...row) - Math.min(...row)).toBeLessThan(2)
  await second.click()
  await header
    .locator('[data-slot="tabs-trigger-wrapper"][data-value="terminal:pty_horizontal_2"]')
    .getByRole("button", { name: "Close tab", exact: true })
    .click()
  await expect(second).toHaveCount(0)
  await expect.poll(() => removed).toEqual([created[1]])
  await expect(shell).toBeVisible()
  await expect(terminal).toBeVisible()
  await expect(page).toHaveURL(href)
  await page.screenshot({ path: ".tmp/workbench-horizontal-tabs.png" })
})
