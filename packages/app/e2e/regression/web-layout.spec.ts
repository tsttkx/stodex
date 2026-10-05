import { expect, test, type Page } from "@playwright/test"
import { base64Encode } from "@stodex-ai/core/util/encode"
import { fixture } from "../smoke/session-timeline.fixture"
import { mockStodexServer } from "../utils/mock-server"

const server = fixture.serverKey
const href = (id: string) => `/server/${base64Encode(server)}/session/${id}`
const menu = (page: Page) => page.locator('[data-slot="titlebar-v2"] button[aria-expanded]').first()

async function setup(page: Page, legacy = false) {
  await mockStodexServer(page, {
    sessions: fixture.sessions,
    directory: fixture.directory,
    project: fixture.project,
    provider: fixture.provider,
    pageMessages: () => ({ items: [] }),
  })
  await page.addInitScript(
    ({ server, ids, directory, legacy }) => {
      if (legacy) localStorage.setItem("settings.v3", JSON.stringify({ general: { newLayoutDesigns: false } }))
      if (!localStorage.getItem("stodex.window.browser.dat:tabs")) {
        localStorage.setItem(
          "stodex.window.browser.dat:tabs",
          JSON.stringify(ids.map((sessionId) => ({ type: "session", server, sessionId }))),
        )
      }
      localStorage.setItem(
        "stodex.global.dat:server",
        JSON.stringify({
          projects: { local: [{ worktree: directory, expanded: true }] },
          lastProject: { local: directory },
        }),
      )
    },
    { server, ids: [fixture.sourceID, fixture.targetID], directory: fixture.directory, legacy },
  )
  await page.goto(href(fixture.sourceID))
}

test("web uses a vertical session list and collapsing it preserves the mounted conversation", async ({ page }) => {
  await setup(page)
  const sidebar = page.locator(".web-session-sidebar")
  await expect(sidebar.locator('[data-slot="titlebar-tabs"]')).toHaveAttribute("data-orientation", "vertical")
  await expect(sidebar.locator(`a[data-titlebar-tab-link][href="${href(fixture.sourceID)}"]`)).toBeVisible()
  const panel = page.locator('[data-component="session-panel"]').first()
  await expect(panel).toBeVisible()
  const node = await panel.elementHandle()
  await menu(page).click()
  await expect(sidebar).toBeHidden()
  expect(await node!.evaluate((element) => element.isConnected)).toBe(true)
  await menu(page).click()
  await expect(sidebar).toBeVisible()
  expect(
    await node!.evaluate((element) => element === document.querySelector('[data-component="session-panel"]')),
  ).toBe(true)
  await sidebar.locator(`a[data-titlebar-tab-link][href="${href(fixture.targetID)}"]`).click()
  await expect(page).toHaveURL(href(fixture.targetID))
})

test("mobile navigation traps focus, preserves IME Escape and restores the trigger", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  await setup(page)
  const drawer = page.locator(".web-navigation")
  await expect(drawer).toBeHidden()
  await menu(page).click()
  await expect(drawer).toBeVisible()
  await expect(drawer).toHaveAttribute("aria-modal", "true")
  const controls = drawer.locator("button, a[href]").filter({ visible: true })
  await controls.first().focus()
  await page.keyboard.press("Shift+Tab")
  await expect(controls.last()).toBeFocused()
  await page.keyboard.press("Tab")
  await expect(controls.first()).toBeFocused()
  await controls.first().dispatchEvent("keydown", { key: "Escape", isComposing: true, bubbles: true })
  await expect(drawer).toBeVisible()
  await page.keyboard.press("Escape")
  await expect(drawer).toBeHidden()
  await expect(menu(page)).toBeFocused()
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
})

test("mobile session navigation closes the drawer and desktop resize restores the list", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  await setup(page)
  await menu(page).click()
  await page.locator(`.web-navigation a[data-titlebar-tab-link][href="${href(fixture.targetID)}"]`).click()
  await expect(page).toHaveURL(href(fixture.targetID))
  await expect(page.locator(".web-navigation")).toBeHidden()
  await page.setViewportSize({ width: 1440, height: 1000 })
  await expect(page.locator(".web-session-sidebar")).toBeVisible()
  await expect(
    page.locator(`.web-navigation a[data-titlebar-tab-link][href="${href(fixture.targetID)}"]`),
  ).toBeVisible()
})

test("settings opened from the mobile rail close with one Escape", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  await setup(page)
  await menu(page).click()
  await page.locator(".web-rail button").last().click()
  await expect(page.locator(".web-navigation")).toBeHidden()
  await expect(page.getByRole("dialog")).toBeVisible()
  await page.keyboard.press("Escape")
  await expect(page.getByRole("dialog")).toHaveCount(0)
  await expect(page.locator(".web-navigation")).toBeHidden()
})

test("an explicit legacy layout preference is preserved on Web", async ({ page }) => {
  await setup(page, true)
  await expect(page.locator('[data-component="sidebar-nav-desktop"]')).toBeAttached()
  await expect(page.locator('[data-component="web-layout"]')).toHaveCount(0)
})

test("vertical session dragging persists the order without closing either session", async ({ page }) => {
  await setup(page)
  const links = page.locator(".web-session-sidebar a[data-titlebar-tab-link]")
  await expect(links).toHaveCount(2)
  await expect(links.first()).toHaveAttribute("href", href(fixture.sourceID))
  const from = await links.first().boundingBox()
  const to = await links.last().boundingBox()
  if (!from || !to) throw new Error("Session list bounds are unavailable")
  await page.mouse.move(from.x + 60, from.y + from.height / 2)
  await page.mouse.down()
  await page.mouse.move(to.x + 60, to.y + to.height / 2, { steps: 12 })
  await page.mouse.up()
  await expect(links.first()).toHaveAttribute("href", href(fixture.targetID))
  await expect(links).toHaveCount(2)
  await page.reload()
  await expect(links.first()).toHaveAttribute("href", href(fixture.targetID))
  await expect(links.last()).toHaveAttribute("href", href(fixture.sourceID))
})

test("desktop workbench actions share one header row and open the existing panels", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 1000 })
  await setup(page)
  const header = page.locator("#stodex-titlebar-right")
  const files = header.getByRole("button", { name: "All files", exact: true })
  const review = header.getByRole("button", { name: "Toggle review", exact: true })
  await expect(files).toBeVisible()
  await expect(review).toBeVisible()
  const rows = await header
    .locator("button")
    .evaluateAll((buttons) => buttons.map((button) => Math.round(button.getBoundingClientRect().y)))
  expect(new Set(rows).size).toBe(1)
  await files.click()
  await expect(page.locator("#review-panel")).toBeVisible()
  await header.getByRole("button", { name: "Open file", exact: true }).click()
  await expect(page.getByRole("textbox", { name: "Search files, commands, and sessions" })).toBeVisible()
  await page.keyboard.press("Escape")
  await header.getByRole("button", { name: "Toggle terminal", exact: true }).click()
  await expect(page.getByRole("region", { name: "Terminal", exact: true })).toBeVisible()
})

for (const width of [768, 800, 1024, 1279]) {
  test(`compact navigation preserves the file workbench at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 })
    await setup(page)
    await expect(page.locator(".web-navigation")).toBeHidden()
    await page.locator("#stodex-titlebar-right").getByRole("button", { name: "All files", exact: true }).click()
    const panel = page.locator("#review-panel")
    await expect(panel).toBeVisible()
    const bounds = await panel.boundingBox()
    expect(bounds!.width).toBeGreaterThanOrEqual(300)
    expect(bounds!.x + bounds!.width).toBeLessThanOrEqual(width)
    const filter = panel.getByRole("combobox", { name: "Filter files", exact: true })
    await filter.click()
    await expect(filter).toBeFocused()
    await menu(page).click()
    await expect(page.locator(".web-navigation")).toHaveAttribute("aria-modal", "true")
    await page.keyboard.press("Escape")
    await expect(page.locator(".web-navigation")).toBeHidden()
    await expect(panel).toBeVisible()
  })
}
