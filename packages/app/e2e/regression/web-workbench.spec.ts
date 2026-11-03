import { expect, test } from "@playwright/test"
import { base64Encode } from "@stodex-ai/core/util/encode"
import { fixture } from "../smoke/session-timeline.fixture"
import { session, project } from "../performance/timeline-stability/fixture"
import { mockStodexServer } from "../utils/mock-server"

test("workbench menu opens a browser tab and rejects non-web addresses", async ({ page }) => {
  await page.setViewportSize({ width: 1600, height: 1000 })
  const host = session()
  await mockStodexServer(page, {
    provider: fixture.provider,
    directory: host.directory,
    project: project(),
    sessions: [host],
    pageMessages: () => ({ items: [] }),
  })
  await page.addInitScript(() =>
    localStorage.setItem("settings.v3", JSON.stringify({ general: { newLayoutDesigns: true } })),
  )
  await page.route("https://example.test/preview", (route) =>
    route.fulfill({ contentType: "text/html", body: "<h1>Browser preview</h1>" }),
  )
  await page.goto(`/server/${base64Encode(fixture.serverKey)}/session/${host.id}`)
  await page.locator('[data-component="prompt-input"]').waitFor()
  const newTab = page.locator('[data-component="web-session-header"]').getByRole("button", { name: "New tab", exact: true })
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
  await browser.getByRole("textbox", { name: "Address" }).fill("https://example.test/preview")
  await browser.getByRole("button", { name: "Go", exact: true }).click()
  await expect(browser.frameLocator("iframe").getByRole("heading", { name: "Browser preview" })).toBeVisible()
  await header.getByRole("tab", { name: /Changes/ }).click()
  await header.getByRole("tab", { name: "Browser", exact: true }).last().click()
  await expect(browser.frameLocator("iframe").getByRole("heading")).toBeVisible()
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
    pageMessages: () => ({ items: [] }),
  })
  await page.addInitScript(() =>
    localStorage.setItem("settings.v3", JSON.stringify({ general: { newLayoutDesigns: true } })),
  )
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
  await page.locator('[data-component="web-session-header"]').getByRole("button", { name: "New tab", exact: true }).click()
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
  await header.getByRole("tab", { name: /Changes/ }).click()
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
