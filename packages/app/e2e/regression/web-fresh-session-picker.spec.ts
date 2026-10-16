import { expect, test, type Page } from "@playwright/test"
import { fixture } from "../smoke/session-timeline.fixture"
import { mockStodexServer } from "../utils/mock-server"

async function setup(page: Page, paths: string[] | null) {
  await mockStodexServer(page, {
    directory: fixture.directory,
    project: fixture.project,
    provider: fixture.provider,
    sessions: [],
    pageMessages: () => ({ items: [] }),
  })
  await page.route(
    (url) => url.pathname === "/project",
    (route) => route.fulfill({ json: [] }),
  )
  const calls: string[] = []
  const creates: unknown[] = []
  await page.route(
    (url) => url.pathname === "/native/directory-picker",
    (route) => {
      calls.push(route.request().method())
      return route.fulfill({ json: route.request().method() === "GET" ? { available: true } : { paths } })
    },
  )
  await page.route(
    (url) => url.pathname === "/session",
    (route) => {
      if (route.request().method() !== "POST") return route.fallback()
      creates.push(route.request().postDataJSON())
      return route.fulfill({ json: { ...fixture.sessions[0], id: "ses_unexpected_fresh_creation" } })
    },
  )
  await page.addInitScript(() => {
    localStorage.setItem("settings.v3", JSON.stringify({ general: { newLayoutDesigns: true } }))
  })
  await page.goto("/")
  await expect(page.locator(".web-sidebar-actions").getByRole("button", { name: "New session", exact: true })).toBeVisible()
  expect(await tabs(page)).toEqual([])
  await expect(page.locator('.web-session-sidebar a[data-action="history-session-select"]')).toHaveCount(0)
  return { calls, creates }
}

async function tabs(page: Page) {
  return page.evaluate(() => JSON.parse(localStorage.getItem("stodex.window.browser.dat:tabs") ?? "[]"))
}

test("fresh Web New session selects a native folder and creates only its local draft", async ({ page }) => {
  const directory = "D:\\中文 空项目"
  const state = await setup(page, [directory])
  await page.locator(".web-sidebar-actions").getByRole("button", { name: "New session", exact: true }).click()
  await expect(page).toHaveURL(/\/new-session\?draftId=/)
  await expect(page.locator('[data-component="prompt-input"]')).toBeVisible()
  await expect
    .poll(() => tabs(page))
    .toEqual([
      {
        type: "draft",
        draftID: new URL(page.url()).searchParams.get("draftId"),
        server: fixture.serverKey,
        directory,
      },
    ])
  await expect(page.getByRole("dialog")).not.toBeVisible()
  await expect(page.locator('.web-session-sidebar a[data-action="history-session-select"]')).toHaveCount(0)
  expect(state.calls).toEqual(["GET", "POST"])
  expect(state.creates).toEqual([])
})

test("fresh Web New session cancellation stays home without creating a draft or session", async ({ page }) => {
  const state = await setup(page, null)
  const response = page.waitForResponse(
    (response) =>
      new URL(response.url()).pathname === "/native/directory-picker" && response.request().method() === "POST",
  )
  await page.locator(".web-sidebar-actions").getByRole("button", { name: "New session", exact: true }).click()
  await response
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))))
  await expect(page).toHaveURL("/")
  expect(await tabs(page)).toEqual([])
  await expect(page.getByRole("dialog")).not.toBeVisible()
  await expect(page.locator('.web-session-sidebar a[data-action="history-session-select"]')).toHaveCount(0)
  expect(state.calls).toEqual(["GET", "POST"])
  expect(state.creates).toEqual([])
})
