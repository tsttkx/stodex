import { expect, test, type Page } from "@playwright/test"
import type { ConfigPermissionSourceGetResponse, PermissionSavedInfo } from "@stodex-ai/sdk/v2"
import { base64Encode } from "@stodex-ai/core/util/encode"
import { fixture } from "../smoke/session-timeline.fixture"
import { mockStodexServer } from "../utils/mock-server"
import { installSseTransport } from "../utils/sse-transport"

type Source = "localSettings" | "projectSettings" | "userSettings"

async function setup(page: Page, fail = false) {
  await installSseTransport(page, { server: fixture.serverKey })
  await mockStodexServer(page, {
    directory: fixture.directory,
    project: fixture.project,
    provider: fixture.provider,
    sessions: fixture.sessions,
    pageMessages: () => ({ items: [] }),
  })
  const state = {
    fail,
    sources: {
      localSettings: {
        permission: { bash: { "safe:*": "allow", "rm:*": "deny" }, read: "ask" },
        permissionMode: "plan",
      },
      projectSettings: {
        permission: { bash: { "safe:*": "deny" }, external_directory: { "D:/private/*": "deny" } },
        permissionMode: "default",
      },
      userSettings: { permission: { bash: { "safe:*": "allow" } }, permissionMode: "dontAsk" },
    } as Record<Source, ConfigPermissionSourceGetResponse>,
    saved: [
      { id: "saved-current", projectID: fixture.project.id, action: "read", resource: "docs/*" },
      { id: "saved-other", projectID: "other-project", action: "read", resource: "secrets/*" },
    ] as PermissionSavedInfo[],
    writes: [] as { source: Source; body: ConfigPermissionSourceGetResponse; directory: string | null }[],
    removed: [] as string[],
    projectFilters: [] as (string | null)[],
  }
  await page.route(
    (url) => url.pathname.startsWith("/config/permission-source/"),
    async (route) => {
      const url = new URL(route.request().url())
      const source = url.pathname.split("/").at(-1) as Source
      if (route.request().method() === "GET") return route.fulfill({ json: state.sources[source] })
      const body = route.request().postDataJSON() as ConfigPermissionSourceGetResponse
      const directory = route.request().headers()["x-stodex-directory"]
      state.writes.push({ source, body, directory: directory ? decodeURIComponent(directory) : null })
      if (state.fail) return route.fulfill({ status: 503, json: { message: "Permission storage unavailable" } })
      state.sources[source] = body
      return route.fulfill({ json: body })
    },
  )
  await page.route(
    (url) => url.pathname === "/api/permission/saved",
    (route) => {
      state.projectFilters.push(new URL(route.request().url()).searchParams.get("projectID"))
      return route.fulfill({ json: { data: state.saved } })
    },
  )
  await page.route(
    (url) => url.pathname.startsWith("/api/permission/saved/"),
    (route) => {
      const id = new URL(route.request().url()).pathname.split("/").at(-1)!
      state.removed.push(id)
      state.saved = state.saved.filter((item) => item.id !== id)
      return route.fulfill({ json: { data: true } })
    },
  )
  await page.route(
    (url) => url.pathname === "/native/directory-picker",
    (route) =>
      route.fulfill({
        json: route.request().method() === "GET" ? { available: true } : { paths: ["D:/allowed-directory"] },
      }),
  )
  await page.goto(`/server/${base64Encode(fixture.serverKey)}/session/${fixture.sourceID}`)
  await expect(page.locator('[data-component="prompt-input"]')).toHaveAttribute("contenteditable", "true")
  return state
}

async function open(page: Page, command = "permissions") {
  const editor = page.locator('[data-component="prompt-input"]')
  await editor.fill(`/${command}`)
  await editor.press("Enter")
  const panel = page.locator('[data-component="web-permissions"]')
  await expect(panel).toBeVisible()
  await expect(panel.getByRole("tab", { name: "Allow", exact: true })).toBeVisible()
  return panel
}

test("Permissions shows actual sources and only saved grants for the current project", async ({ page }) => {
  const state = await setup(page)
  const panel = await open(page)
  await expect(panel.locator('[data-permission-tool="bash"]')).toHaveCount(2)
  await expect(panel.locator('[data-permission-source="saved"]')).toContainText("Read(docs/*)")
  await expect(panel).not.toContainText("secrets")
  expect(state.projectFilters).toEqual([fixture.project.id])
  await panel.getByRole("tab", { name: "Deny", exact: true }).click()
  await expect(panel.locator('[data-permission-tool="external_directory"]')).toBeVisible()
  await expect(panel).toContainText("Bash(rm:*)")
  await panel.getByRole("tab", { name: "Ask", exact: true }).click()
  await expect(panel).toContainText("Read")
  await page.keyboard.press("Escape")
  await expect(panel).toHaveCount(0)
  expect(state.writes).toHaveLength(0)
})

test("Adding rules updates one exact source and preserves its latest mode and unrelated rules", async ({ page }) => {
  const state = await setup(page)
  const panel = await open(page, "allowed-tools")
  for (const source of ["localSettings", "projectSettings", "userSettings"] as const) {
    await panel.locator('[data-action="permission-add"]').click()
    await panel.getByLabel("Permission rule", { exact: true }).fill("Bash(git:*)")
    await panel.getByRole("button", { name: "Continue", exact: true }).click()
    state.sources[source] = {
      ...state.sources[source],
      permission: { ...(state.sources[source].permission as object), write: "ask" },
    }
    await panel.locator(`[data-save-source="${source}"]`).click()
    await expect(panel.getByRole("tab", { name: "Allow", exact: true })).toBeVisible()
    expect(state.writes.at(-1)?.source).toBe(source)
    expect(state.writes.at(-1)?.body.permissionMode).toBe(
      source === "localSettings" ? "plan" : source === "projectSettings" ? "default" : "dontAsk",
    )
    expect(state.writes.at(-1)?.body.permission).toMatchObject({ write: "ask", bash: { "git:*": "allow" } })
    expect(state.writes.at(-1)?.directory).toBe(fixture.directory)
  }
  expect(state.sources.localSettings.permission).toMatchObject({ bash: { "safe:*": "allow", "rm:*": "deny" } })
  expect(state.sources.projectSettings.permission).toMatchObject({ bash: { "safe:*": "deny" } })
})

test("Deleting a rule needs confirmation and leaves identical rules in other sources intact", async ({ page }) => {
  const state = await setup(page)
  const panel = await open(page)
  const rule = panel.locator('[data-permission-source="localSettings"][data-permission-tool="bash"]')
  await rule.click()
  await panel.getByRole("button", { name: "No", exact: true }).click()
  expect(state.writes).toHaveLength(0)
  await rule.click()
  await panel.locator('[data-action="permission-delete-confirm"]').click()
  await expect(rule).toHaveCount(0)
  await expect(panel.locator('[data-permission-source="userSettings"][data-permission-tool="bash"]')).toBeVisible()
  expect(state.sources.localSettings).toMatchObject({
    permissionMode: "plan",
    permission: { bash: { "rm:*": "deny" } },
  })
  expect(state.writes).toHaveLength(1)
})

test("Saved authorization deletion uses its real ID and never another project's grant", async ({ page }) => {
  const state = await setup(page)
  const panel = await open(page)
  await panel.locator('[data-permission-source="saved"]').click()
  await panel.locator('[data-action="permission-delete-confirm"]').click()
  await expect(panel.locator('[data-permission-source="saved"]')).toHaveCount(0)
  expect(state.removed).toEqual(["saved-current"])
  expect(state.saved).toEqual([
    { id: "saved-other", projectID: "other-project", action: "read", resource: "secrets/*" },
  ])
  expect(state.writes).toHaveLength(0)
})

test("Workspace additions use the native folder picker and retain the parent rule manager", async ({ page }) => {
  const state = await setup(page)
  const panel = await open(page)
  await panel.getByRole("tab", { name: "Workspace", exact: true }).click()
  await expect(panel).toContainText("Original working directory")
  await panel.getByRole("button", { name: "Add directory…", exact: true }).click()
  await expect(panel).toContainText("Where should this rule be saved?")
  await panel.locator('[data-save-source="localSettings"]').click()
  await expect(panel).toContainText("D:/allowed-directory")
  expect(state.sources.localSettings.permission).toMatchObject({
    external_directory: { "D:/allowed-directory/*": "allow" },
  })
  expect(state.sources.localSettings.permissionMode).toBe("plan")
})

test("Invalid input and failed writes do not silently modify permissions", async ({ page }) => {
  const state = await setup(page, true)
  const panel = await open(page)
  await panel.locator('[data-action="permission-add"]').click()
  await panel.getByLabel("Permission rule", { exact: true }).fill("Bash(broken")
  await panel.getByRole("button", { name: "Continue", exact: true }).click()
  await expect(panel.getByRole("alert")).toBeVisible()
  expect(state.writes).toHaveLength(0)
  await panel.getByLabel("Permission rule", { exact: true }).fill("Bash(git:*)")
  await panel.getByRole("button", { name: "Continue", exact: true }).click()
  await panel.locator('[data-save-source="localSettings"]').click()
  await expect(panel.getByRole("alert")).toBeVisible()
  await expect(panel.locator('[data-save-source="localSettings"]')).toBeEnabled()
  expect(state.sources.localSettings.permission).toMatchObject({ bash: { "safe:*": "allow", "rm:*": "deny" } })
  state.fail = false
  await panel.locator('[data-save-source="localSettings"]').click()
  await expect(panel.locator('[data-permission-pattern="git:*"]')).toBeVisible()
})

test("A failed source read cannot appear as an empty editable rule list and can be retried", async ({ page }) => {
  const state = await setup(page)
  const response = { fail: true }
  await page.route(
    (url) => url.pathname === "/config/permission-source/projectSettings",
    (route) =>
      route.fulfill(
        response.fail
          ? { status: 503, json: { message: "Project permissions unavailable" } }
          : { json: state.sources.projectSettings },
      ),
  )
  const editor = page.locator('[data-component="prompt-input"]')
  await editor.fill("/permissions")
  await editor.press("Enter")
  const panel = page.locator('[data-component="web-permissions"]')
  await expect(panel.getByRole("alert")).toBeVisible()
  await expect(panel.locator('[data-action="permission-add"]')).toHaveCount(0)
  response.fail = false
  await panel.getByRole("button", { name: "Refresh", exact: true }).click()
  await expect(panel.getByRole("tab", { name: "Allow", exact: true })).toBeVisible()
  await expect(panel.getByRole("alert")).toHaveCount(0)
  expect(state.writes).toEqual([])
})
