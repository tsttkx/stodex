import { expect, test, type Page } from "@playwright/test"
import { base64Encode } from "@stodex-ai/core/util/encode"
import { fixture } from "../smoke/session-timeline.fixture"
import { mockStodexServer } from "../utils/mock-server"
import { historyMessages, session, sessionID } from "../performance/timeline-stability/fixture"

async function setup(page: Page) {
  const errors: string[] = []
  page.on("pageerror", (error) => errors.push(error.message))
  await mockStodexServer(page, {
    sessions: [session()],
    directory: session().directory,
    project: fixture.project,
    provider: fixture.provider,
    pageMessages: () => ({ items: historyMessages(30) }),
  })
  await page.route(
    (url) => url.pathname === "/agent",
    (route) =>
      route.fulfill({
        json: ["general", "explore", "plan", "summary"].map((name) => ({
          name,
          native: true,
          mode: "subagent",
          description: `Definition of ${name}`,
          prompt: `Instructions for ${name}`,
          permission: [],
          options: {},
        })),
      }),
  )
  await page.addInitScript((server) => {
    localStorage.setItem("stodex.global.dat:server", JSON.stringify({ list: [server] }))
    localStorage.setItem("stodex.global.dat:language", JSON.stringify({ locale: "en" }))
    localStorage.setItem("settings.v3", JSON.stringify({ general: { newLayoutDesigns: true } }))
  }, fixture.serverKey)
  await page.goto(`/server/${base64Encode(fixture.serverKey)}/session/${sessionID}`)
  await expect(page.locator('[data-component="session-timeline"]')).toBeVisible()
  return errors
}

test("Home restores the same conversation, draft and scroll position after each full-workspace page", async ({
  page,
}, info) => {
  await page.setViewportSize({ width: 1440, height: 1000 })
  const errors = await setup(page)
  const home = page.locator('[data-action="activity-home"]')
  await expect(home).toHaveAttribute("aria-pressed", "true")
  await expect(home).toHaveCSS("color", "rgb(23, 23, 23)")
  await expect(home).toHaveCSS("background-color", "rgb(233, 233, 233)")
  const composer = page.locator('[data-component="prompt-input"]')
  await composer.fill("Retain this draft across all application pages")
  const timeline = page.locator('[data-component="session-timeline"]')
  const original = await timeline.elementHandle()
  const viewport = timeline.locator(".scroll-view__viewport").first()
  await viewport.evaluate((element) => {
    element.scrollTop = Math.max(0, element.scrollHeight - element.clientHeight - 600)
  })
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))))
  const top = await viewport.evaluate((element) => element.scrollTop)
  const width = (await timeline.boundingBox())!.width
  for (const [action, selector] of [
    ["agent-manager", '[data-component="web-agent-manager"]'],
    ["activity-plugins", '[data-component="plugin-market"]'],
    ["activity-usage", ".activity-page"],
    ["activity-settings", ".settings-v2-page"],
  ]) {
    const trigger = page.locator(`[data-action="${action}"]`)
    await trigger.click()
    await expect(page.locator(selector!)).toBeVisible()
    await expect(trigger).toHaveAttribute("aria-pressed", "true")
    await expect(page.locator(".web-session-sidebar")).toBeHidden()
    await expect(page.locator(".web-navigation")).toHaveCSS("width", "52px")
    await expect(page.locator(".web-conversation-surface")).toHaveCSS("visibility", "hidden")
    const main = (await page.locator(".web-main").boundingBox())!
    const rail = (await page.locator(".web-navigation").boundingBox())!
    expect(Math.abs(main.x - rail.x - rail.width)).toBeLessThan(2)
    expect(Math.abs(main.x + main.width - 1440)).toBeLessThan(2)
    if (action === "activity-settings")
      expect(Math.abs((await page.locator(selector!).boundingBox())!.height - main.height)).toBeLessThan(2)
    await page.screenshot({ path: info.outputPath(`${action}-full-workspace.png`) })
    await home.click()
    await expect(home).toHaveAttribute("aria-pressed", "true")
    await expect(page.locator(".web-session-sidebar")).toBeVisible()
    await expect(composer).toHaveText("Retain this draft across all application pages")
    expect(await timeline.evaluate((element, previous) => element === previous, original)).toBe(true)
    await expect.poll(() => viewport.evaluate((element) => element.scrollTop)).toBeCloseTo(top, 0)
    expect((await timeline.boundingBox())!.width).toBe(width)
  }
  expect(errors).toEqual([])
})

for (const width of [1920, 1280, 390])
  test(`new chat matches the compact centered reference at ${width}px`, async ({ page }, info) => {
    await page.setViewportSize({ width, height: 1000 })
    const errors = await setup(page)
    if (width < 1024) await page.getByRole("button", { name: "Toggle menu", exact: true }).click()
    await page.locator(".web-brand").click()
    await expect(page).toHaveURL(/\/new-session/)
    const design = page.locator('[data-component="session-new-design"]')
    await expect(design).toBeVisible()
    await expect(page.locator(".web-conversation-heading")).toBeHidden()
    await expect(page.locator('[data-component="web-session-header"]')).toHaveCount(0)
    const composer = page.locator('[data-component="session-new-composer"]')
    await expect(composer).toBeVisible()
    const box = (await composer.boundingBox())!
    const area = (await design.boundingBox())!
    expect(box.width).toBeLessThanOrEqual(737)
    expect(box.width).toBeLessThan(area.width)
    if (width === 1280) expect(box.width).toBeLessThanOrEqual(500)
    expect(Math.abs(box.x + box.width / 2 - (area.x + area.width / 2))).toBeLessThan(2)
    expect(box.y + box.height).toBeLessThanOrEqual(area.y + area.height)
    await expect(design.locator(".web-welcome-mark")).toHaveCSS("width", "40px")
    const heading = (await design.locator("h1").boundingBox())!
    expect(heading.y).toBeGreaterThan(area.y + area.height * 0.25)
    expect(heading.y + heading.height).toBeLessThan(box.y)
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
    await page.screenshot({ path: info.outputPath(`new-chat-${width}.png`) })
    expect(errors).toEqual([])
  })

test("full pages retain the navigation rail on small windows and Settings closes with Escape", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 })
  await setup(page)
  await page.locator('[data-action="activity-settings"]').click()
  await expect(page.locator(".settings-v2-page")).toBeVisible()
  await page.setViewportSize({ width: 640, height: 800 })
  await expect(page.locator(".web-rail")).toBeVisible()
  await expect(page.locator(".web-session-sidebar")).toBeHidden()
  await expect(page.getByRole("tab", { name: "General", exact: true })).toBeVisible()
  await page.keyboard.press("Escape")
  await expect(page.locator(".settings-v2-page")).toHaveCount(0)
  await expect(page.locator('[data-action="activity-home"]')).toHaveAttribute("aria-pressed", "true")
})

test("Settings follows the reference column, grouped rows, themed switches and searchable navigation", async ({
  page,
}, info) => {
  await page.setViewportSize({ width: 1920, height: 1080 })
  const errors = await setup(page)
  await page.locator('[data-action="activity-settings"]').click()
  const settings = page.locator(".settings-v2-page")
  await expect(settings).toBeVisible()
  const navigation = settings.locator('[data-slot="tabs-v2-list"]')
  await expect(navigation).toHaveCSS("width", "270px")
  await expect(navigation.getByRole("heading", { name: "Settings", exact: true })).toBeVisible()
  await expect(settings.locator(".settings-v2-tab-title")).toHaveCSS("font-size", "26px")
  const body = settings.locator(".settings-v2-tab-body")
  expect((await body.locator('[data-component="settings-v2-list"]').first().boundingBox())!.width).toBe(728)
  await expect(body.locator('[data-component="settings-v2-list"]').first()).toHaveCSS("border-top-width", "1px")
  await expect(navigation.getByRole("tab", { name: "Appearance", exact: true })).toBeVisible()
  await expect(navigation.getByRole("tab", { name: "System notifications", exact: true })).toBeVisible()
  const checked = settings.locator('[data-component="switch"][data-checked] [data-slot="switch-control"]').first()
  const foreground = await settings.locator(".settings-v2-tab-title").evaluate((title) => getComputedStyle(title).color)
  await expect(checked).toHaveCSS("background-color", foreground)
  await expect(checked).toHaveCSS("width", "32px")
  await page.screenshot({ path: info.outputPath("settings-reference-layout.png") })
  const search = settings.getByRole("searchbox", { name: "Search settings pages", exact: true })
  await search.fill("Models")
  await expect(settings.getByRole("tab")).toHaveCount(1)
  await search.press("ArrowDown")
  await expect(settings.getByRole("tab", { name: "Models", exact: true })).toBeFocused()
  await page.keyboard.press("Enter")
  await expect(settings.locator(".settings-v2-tab-title")).toHaveText("Models")
  await search.fill("NoSuchSetting")
  await expect(settings.getByRole("status")).toContainText("No matching settings pages")
  await search.press("Escape")
  await expect(search).toHaveValue("")
  await expect(settings).toBeVisible()
  await expect(settings.getByRole("tab")).toHaveCount(10)
  await search.press("Escape")
  await expect(settings).toHaveCount(0)
  expect(errors).toEqual([])
})
