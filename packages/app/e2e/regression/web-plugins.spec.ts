import { expect, test, type Page } from "@playwright/test"
import { base64Encode } from "@stodex-ai/core/util/encode"
import { fixture } from "../smoke/session-timeline.fixture"
import { mockStodexServer } from "../utils/mock-server"
import { installSseTransport } from "../utils/sse-transport"

async function setup(page: Page) {
  await installSseTransport(page, { server: fixture.serverKey })
  await mockStodexServer(page, {
    directory: fixture.directory,
    project: fixture.project,
    provider: fixture.provider,
    sessions: fixture.sessions,
    pageMessages: () => ({ items: [] }),
  })
  const state = {
    fail: false,
    gate: undefined as Promise<void> | undefined,
    entries: [
      {
        spec: "fixture-plugin",
        source: `${fixture.directory}/.stodex/stodex.json`,
        scope: "project",
        kind: "server",
        editable: true,
        options: { custom: "retained" },
      },
      {
        spec: "fixture-plugin",
        source: "D:/isolated-user/stodex.json",
        scope: "global",
        kind: "server",
        editable: true,
      },
      {
        spec: "discovered-plugin",
        source: `${fixture.directory}/.stodex`,
        scope: "project",
        kind: "server",
        editable: false,
      },
    ],
    errors: ["Fixture plugin failed to load its entrypoint"],
    writes: [] as { path: string; body: Record<string, unknown>; directory: string; origin: string }[],
    reloads: 0,
    commands: 0,
    agents: 0,
    executions: [] as string[],
  }
  page.on("request", (request) => {
    // Runtime attachment observes the selected session without admitting a prompt.
    // Both generations of create/prompt endpoints must still fail this assertion.
    if (
      request.method() === "POST" &&
      /^\/(?:api\/)?session(?:$|\/[^/]+\/(?:message|prompt|prompt_async|command|resume)$)/.test(
        new URL(request.url()).pathname,
      )
    )
      state.executions.push(request.url())
  })
  await page.route(
    (url) => url.pathname === "/plugin" || url.pathname.startsWith("/plugin/"),
    async (route) => {
      const request = route.request()
      const url = new URL(request.url())
      if (request.method() === "GET")
        return route.fulfill({ json: { directory: fixture.directory, entries: state.entries, errors: state.errors } })
      const body = request.postDataJSON() as Record<string, unknown>
      state.writes.push({
        path: url.pathname,
        body,
        directory: decodeURIComponent(request.headers()["x-stodex-directory"] ?? ""),
        origin: url.origin,
      })
      await state.gate
      if (state.fail) return route.fulfill({ status: 400, json: { message: "Fixture plugin write rejected" } })
      if (url.pathname === "/plugin/uninstall") {
        state.entries = state.entries.filter((entry) => entry.spec !== body.spec || entry.source !== body.source)
        return route.fulfill({ json: { changed: true } })
      }
      return route.fulfill({
        json: {
          directory: fixture.directory,
          items: [{ file: `${fixture.directory}/.stodex/stodex.json`, kind: "server", mode: "add" }],
        },
      })
    },
  )
  await page.route(
    (url) => url.pathname === "/config/reload-plugins",
    (route) => {
      state.reloads++
      return route.fulfill({ status: 204 })
    },
  )
  await page.route(
    (url) => url.pathname === "/command",
    (route) => {
      state.commands++
      return route.fulfill({ json: [] })
    },
  )
  await page.route(
    (url) => url.pathname === "/agent",
    (route) => {
      state.agents++
      return route.fulfill({ json: [] })
    },
  )
  await page.goto(`/server/${base64Encode(fixture.serverKey)}/session/${fixture.sourceID}`)
  return state
}

async function open(page: Page, slash = "plugins", send = false) {
  const editor = page.locator('[data-component="prompt-input"]')
  await editor.fill(`/${slash}`)
  if (send) await page.locator('[data-action="prompt-submit"]').click()
  if (!send) await editor.press("Enter")
  const panel = page.locator('[data-component="web-plugins"]')
  await expect(panel).toBeVisible()
  await expect(panel.getByRole("button", { name: "Refresh", exact: true })).toBeEnabled()
  return panel
}

for (const slash of ["plugin", "plugins", "marketplace"]) {
  for (const send of [false, true]) {
    test(`/${slash} ${send ? "Send" : "Enter"} opens actual management without executing a model request`, async ({
      page,
    }) => {
      const state = await setup(page)
      const panel = await open(page, slash, send)
      await expect(
        panel.getByRole("tab", { name: slash === "marketplace" ? "Marketplaces" : "Discover", exact: true }),
      ).toHaveAttribute("aria-selected", "true")
      await expect(panel).toContainText(slash === "marketplace" ? "No marketplace service" : "No plugin catalog")
      await page.keyboard.press("Escape")
      await expect(panel).toHaveCount(0)
      expect(state.executions).toEqual([])
      expect(state.writes).toEqual([])
    })
  }
}

for (const send of [false, true]) {
  test(`Plugins management in a fresh draft through ${send ? "Send" : "Enter"} does not create a session`, async ({
    page,
  }) => {
    const state = await setup(page)
    const editor = page.locator('[data-component="prompt-input"]')
    await editor.fill("/new")
    await editor.press("Enter")
    await expect(page).toHaveURL(/\/new-session\?draftId=/)
    const before = page.url()
    const panel = await open(page, "plugins", send)
    await panel.getByRole("tab", { name: "Installed", exact: true }).click()
    await expect(panel.locator("[data-plugin-spec]")).toHaveCount(3)
    await page.keyboard.press("Escape")
    expect(page.url()).toBe(before)
    expect(state.executions).toEqual([])
    expect(state.writes).toEqual([])
  })
}

test("Installed plugins retain exact sources/options, search, read-only state and detail back navigation", async ({
  page,
}) => {
  await setup(page)
  const panel = await open(page)
  await panel.getByRole("tab", { name: "Installed", exact: true }).click()
  await expect(panel.locator("[data-plugin-spec]")).toHaveCount(3)
  await panel.getByRole("textbox", { name: "Search plugins" }).fill("isolated-user")
  await expect(panel.locator("[data-plugin-spec]")).toHaveCount(1)
  await panel.getByRole("textbox", { name: "Search plugins" }).fill("")
  await panel.locator(`[data-plugin-source="${fixture.directory}/.stodex/stodex.json"]`).click()
  await expect(panel).toContainText('"custom": "retained"')
  await expect(panel).toContainText("does not support enabling or disabling")
  await page.keyboard.press("Escape")
  await expect(panel.locator("[data-plugin-spec]")).toHaveCount(3)
  await panel.locator('[data-plugin-spec="discovered-plugin"]').click()
  await expect(panel).toContainText("outside an editable configuration file")
  await expect(panel.getByRole("button", { name: "Uninstall", exact: true })).toHaveCount(0)
  await page.keyboard.press("Escape")
  await panel.getByRole("tab", { name: "Errors", exact: false }).click()
  await expect(panel).toContainText("Fixture plugin failed to load its entrypoint")
})

test("Uninstall keeps identical plugins in another source and failed changes retain the configured entry", async ({
  page,
}) => {
  const state = await setup(page)
  const panel = await open(page)
  await panel.getByRole("tab", { name: "Installed", exact: true }).click()
  await panel.locator(`[data-plugin-source="${fixture.directory}/.stodex/stodex.json"]`).click()
  state.fail = true
  await panel.getByRole("button", { name: "Uninstall", exact: true }).click()
  await expect(panel.getByRole("alert")).toHaveText("Fixture plugin write rejected")
  expect(state.entries).toHaveLength(3)
  state.fail = false
  await panel.getByRole("button", { name: "Uninstall", exact: true }).click()
  await expect(panel.locator("[data-plugin-spec]")).toHaveCount(2)
  await expect(panel.locator('[data-plugin-source="D:/isolated-user/stodex.json"]')).toBeVisible()
  expect(state.writes).toHaveLength(2)
  expect(state.writes[1]).toMatchObject({
    path: "/plugin/uninstall",
    body: { spec: "fixture-plugin", source: `${fixture.directory}/.stodex/stodex.json` },
    directory: fixture.directory,
    origin: fixture.serverKey,
  })
})

test("Installation captures package, scope and replacement while reload refreshes real commands and agents", async ({
  page,
}) => {
  const state = await setup(page)
  const panel = await open(page)
  await panel.getByRole("button", { name: "Install plugin", exact: true }).click()
  await panel.getByLabel("Package name or local path").fill("./fixture-plugin")
  await panel.getByLabel("Installation scope").selectOption("project")
  await panel.getByLabel("Replace an existing package version").check()
  await panel.getByRole("button", { name: "Install plugin", exact: true }).click()
  await expect(panel.getByRole("tab", { name: "Installed", exact: true })).toHaveAttribute("aria-selected", "true")
  expect(state.writes).toEqual([
    {
      path: "/plugin/install",
      body: { spec: "./fixture-plugin", scope: "project", force: true },
      directory: fixture.directory,
      origin: fixture.serverKey,
    },
  ])
  const commands = state.commands
  const agents = state.agents
  await panel.getByRole("button", { name: "Reload plugins", exact: true }).click()
  await expect.poll(() => state.reloads).toBe(1)
  await expect.poll(() => state.commands).toBeGreaterThan(commands)
  await expect.poll(() => state.agents).toBeGreaterThan(agents)
  await expect(panel.getByRole("button", { name: "Reload plugins", exact: true })).toBeEnabled()
})

test("Closing during a write does not close or contaminate a newly opened management panel", async ({ page }) => {
  const state = await setup(page)
  const gate = Promise.withResolvers<void>()
  state.gate = gate.promise
  state.fail = true
  const panel = await open(page)
  try {
    await panel.getByRole("tab", { name: "Installed", exact: true }).click()
    await panel.locator(`[data-plugin-source="${fixture.directory}/.stodex/stodex.json"]`).click()
    await panel.getByRole("button", { name: "Uninstall", exact: true }).click()
    await expect.poll(() => state.writes.length).toBe(1)
    await page.keyboard.press("Escape")
    await page.keyboard.press("Escape")
    await expect(panel).toHaveCount(0)
    await open(page, "marketplace")
    gate.resolve()
    await expect(panel.getByRole("tab", { name: "Marketplaces", exact: true })).toHaveAttribute("aria-selected", "true")
    await expect(panel.getByRole("alert")).toHaveCount(0)
  } finally {
    gate.resolve()
  }
})
