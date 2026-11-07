import { expect, test, type Page } from "@playwright/test"
import { mockStodexServer } from "../utils/mock-server"
import { fixture } from "../smoke/session-timeline.fixture"

const directory = "D:/Projects/中文 工作目录"
async function setup(page: Page, paths: string[] | null, sidebar = false) {
  await mockStodexServer(page, {
    directory: fixture.directory,
    project: { ...fixture.project, id: "global", vcs: undefined },
    provider: fixture.provider,
    sessions: [],
    pageMessages: () => ({ items: [] }),
    fileList: () => [],
  })
  await page.route(
    (url) => url.pathname === "/native/directory-picker",
    (route) =>
      route.fulfill({
        json: route.request().method() === "GET" ? { available: true } : { paths },
      }),
  )
  await page.addInitScript(
    ({ server, directory }) => {
      if (!localStorage.getItem("stodex.global.dat:server"))
        localStorage.setItem("stodex.global.dat:server", JSON.stringify({ list: [server] }))
      localStorage.setItem("settings.v3", JSON.stringify({ general: { newLayoutDesigns: true } }))
      if (!localStorage.getItem("stodex.window.browser.dat:tabs"))
        localStorage.setItem(
          "stodex.window.browser.dat:tabs",
          JSON.stringify([{ type: "draft", draftID: "project_test", server, directory }]),
        )
    },
    { server: fixture.serverKey, directory: fixture.directory },
  )
  await page.goto("/new-session?draftId=project_test")
  if (sidebar) {
    await page.locator('[data-action="web-project-create"]').click()
    return page.locator('[data-component="web-create-project"]')
  }
  await page.locator('[data-action="prompt-project"]').click()
  await expect(page.locator("#prompt-project-menu")).not.toContainText("Don't work in a project")
  await page.getByRole("menuitem", { name: "New project", exact: true }).click()
  return page.locator('[data-component="web-create-project"]')
}

test("sidebar project plus opens the reference dialog and retains an empty named project", async ({ page }, info) => {
  await page.setViewportSize({ width: 1440, height: 1000 })
  const dialog = await setup(page, [directory], true)
  await expect(dialog).toBeVisible()
  await expect(dialog.getByRole("textbox", { name: "Project name" })).toBeFocused()
  await expect(page.locator('[data-component="dialog-overlay"]')).toHaveCSS("background-color", "rgba(0, 0, 0, 0.15)")
  await dialog.getByRole("textbox", { name: "Project name" }).fill("New named project")
  await page.screenshot({ path: info.outputPath("create-project.png") })
  await dialog.getByRole("button", { name: "Add", exact: true }).click()
  await expect(dialog.locator('[data-slot="project-directory"]')).toHaveText(directory)
  await dialog.getByRole("button", { name: "Create project" }).click()
  await expect(dialog).toHaveCount(0)
  await expect(page.locator('[data-action="prompt-project"]')).toContainText("New named project")
  await expect(page.locator(".web-welcome h1")).toContainText("New named project")
  const project = page.locator('[data-component="web-history-directory"]').filter({ hasText: "New named project" })
  await expect(project).toHaveCount(1)
  await project.locator('[data-action="history-directory-toggle"]').click()
  await expect(project.locator('[data-action="history-directory-more"]')).toHaveCount(0)
  await page.reload()
  await page.locator('[data-action="history-projects"]').click()
  await expect(project).toHaveCount(1)
  await expect(page.locator('[data-action="prompt-project"]')).toContainText("New named project")
})

test("project creation requires a folder, persists its name, and submits in the selected directory", async ({
  page,
}) => {
  const dialog = await setup(page, [directory])
  await dialog.getByRole("textbox", { name: "Project name" }).fill("Directory acceptance")
  await page.screenshot({ path: ".tmp/web-create-project-dialog.png" })
  await expect(dialog.getByRole("button", { name: "Create project" })).toBeDisabled()
  await dialog.getByRole("button", { name: "Add", exact: true }).click()
  await expect(dialog.locator('[data-slot="project-directory"]')).toHaveText(directory)
  await dialog.getByRole("button", { name: "Create project" }).click()
  await expect(dialog).not.toBeVisible()
  await expect(page.locator('[data-action="prompt-project"]')).toContainText("Directory acceptance")
  await page.reload()
  await expect(page.locator('[data-action="prompt-project"]')).toContainText("Directory acceptance")
  const created: string[] = []
  await page.route(
    (url) => url.pathname === "/session",
    (route) => {
      if (route.request().method() !== "POST") return route.fallback()
      created.push(
        new URL(route.request().url()).searchParams.get("directory") ??
          decodeURIComponent(route.request().headers()["x-stodex-directory"] ?? ""),
      )
      return route.fulfill({ status: 503, json: { message: "End test after verifying the creation directory" } })
    },
  )
  await page.locator('[data-component="prompt-input"]').fill("Check the selected working directory")
  await expect(page.getByRole("button", { name: "Send", exact: true })).toBeEnabled()
  await page.getByRole("button", { name: "Send", exact: true }).click()
  await expect.poll(() => created).toEqual([directory])
})

test("cancelling folder selection cannot create or retarget a project", async ({ page }) => {
  const dialog = await setup(page, null)
  const chosen = page.waitForResponse(
    (response) =>
      new URL(response.url()).pathname === "/native/directory-picker" && response.request().method() === "POST",
  )
  await dialog.getByRole("button", { name: "Add", exact: true }).click()
  await chosen
  await expect(dialog.getByRole("button", { name: "Create project" })).toBeDisabled()
  await dialog.getByRole("button", { name: "Cancel", exact: true }).click()
  await expect(dialog).not.toBeVisible()
  expect(
    await page.evaluate(() => JSON.parse(localStorage.getItem("stodex.window.browser.dat:tabs") ?? "[]")[0].directory),
  ).toBe(fixture.directory)
})

test("unreadable folders show an error without changing the draft", async ({ page }) => {
  const dialog = await setup(page, [directory])
  await dialog.getByRole("button", { name: "Add", exact: true }).click()
  await expect(dialog.locator('[data-slot="project-directory"]')).toHaveText(directory)
  await page.route(
    (url) => url.pathname === "/file" && url.searchParams.get("directory") === directory,
    (route) => route.fulfill({ status: 403, json: { message: "Folder unavailable" } }),
  )
  await dialog.getByRole("button", { name: "Create project" }).click()
  await expect(dialog.getByRole("alert")).toBeVisible()
  expect(
    await page.evaluate(() => JSON.parse(localStorage.getItem("stodex.window.browser.dat:tabs") ?? "[]")[0].directory),
  ).toBe(fixture.directory)
})

test("closing and reopening the sidebar dialog ignores a late native folder selection", async ({ page }) => {
  const dialog = await setup(page, [directory], true)
  const gate = Promise.withResolvers<void>()
  const reached = Promise.withResolvers<void>()
  await page.route(
    (url) => url.pathname === "/native/directory-picker",
    async (route) => {
      if (route.request().method() === "GET") return route.fulfill({ json: { available: true } })
      reached.resolve()
      await gate.promise
      return route.fulfill({ json: { paths: [directory] } })
    },
  )
  await dialog.getByRole("button", { name: "Add", exact: true }).click()
  await reached.promise
  await page.keyboard.press("Escape")
  await expect(dialog).toHaveCount(0)
  await page.locator('[data-action="web-project-create"]').click()
  await expect(dialog).toBeVisible()
  const response = page.waitForResponse(
    (response) =>
      response.request().method() === "POST" && new URL(response.url()).pathname === "/native/directory-picker",
  )
  gate.resolve()
  await (await response).finished()
  await expect(dialog.locator('[data-slot="project-directory"]')).toHaveCount(0)
  await expect(dialog.getByRole("button", { name: "Create project" })).toBeDisabled()
  await expect(page).toHaveURL(/draftId=project_test/)
})

test("closing a project dialog during folder validation cannot create a project later", async ({ page }) => {
  const dialog = await setup(page, [directory], true)
  await dialog.getByRole("textbox", { name: "Project name" }).fill("Cancelled project")
  await dialog.getByRole("button", { name: "Add", exact: true }).click()
  await expect(dialog.locator('[data-slot="project-directory"]')).toHaveText(directory)
  const gate = Promise.withResolvers<void>()
  const reached = Promise.withResolvers<void>()
  await page.route(
    (url) => url.pathname === "/file" && url.searchParams.get("directory") === directory,
    async (route) => {
      reached.resolve()
      await gate.promise
      return route.fulfill({ json: [] })
    },
  )
  await dialog.getByRole("button", { name: "Create project" }).click()
  await reached.promise
  await page.keyboard.press("Escape")
  await expect(dialog).toHaveCount(0)
  const response = page.waitForResponse(
    (response) =>
      new URL(response.url()).pathname === "/file" &&
      new URL(response.url()).searchParams.get("directory") === directory,
  )
  gate.resolve()
  await (await response).finished()
  await expect(page).toHaveURL(/draftId=project_test/)
  await expect(page.locator('[data-action="prompt-project"]')).not.toContainText("Cancelled project")
  await page.locator('[data-action="history-projects"]').click()
  await expect(
    page.locator('[data-component="web-history-directory"]').filter({ hasText: "Cancelled project" }),
  ).toHaveCount(0)
})
