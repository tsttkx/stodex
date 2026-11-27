import { expect, test, type Page } from "@playwright/test"
import { base64Encode } from "@stodex-ai/core/util/encode"
import { fixture } from "../smoke/session-timeline.fixture"
import { mockStodexServer } from "../utils/mock-server"
import { installSseTransport } from "../utils/sse-transport"

async function setup(page: Page) {
  await page.addInitScript((server) => {
    localStorage.setItem("stodex.global.dat:server", JSON.stringify({ list: [server] }))
  }, fixture.serverKey)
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
    skillResponse: { data: [] } as { data?: unknown[] },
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
      if (url.pathname === "/plugin/markets") return route.fulfill({ json: [] })
      if (url.pathname === "/plugin/builtin/browser") return route.fulfill({ json: true })
      if (url.pathname === "/plugin/market") return route.fulfill({ json: {
        entries: url.searchParams.get("source") === "stodex" ? [{ name: "video-agent-kit", displayName: "Video Agent Kit", directory: "plugins/video-agent-kit", description: "Video editing in Stodex", publisher: "tsttkx", url: "https://github.com/tsttkx/stodex-plugins/tree/main/plugins/video-agent-kit" }] : [],
        updatedAt: Date.now(),
      } })
      if (url.pathname === "/plugin/market/details") return route.fulfill({ json: {
        installable: true, revision: "a".repeat(40), skills: ["video-agent"], commands: ["video-edit"], agents: [], servers: [], unavailable: [], requires: [],
      } })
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
    (url) => url.pathname === "/api/skill",
    (route) => route.fulfill({ json: state.skillResponse }),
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
  await page.goto(`/server/${base64Encode(fixture.serverKey)}/session/${fixture.sourceID}`, { waitUntil: "domcontentloaded" })
  return state
}

async function open(page: Page, slash = "plugins", send = false) {
  const editor = page.locator('[data-component="prompt-input"]')
  await editor.fill(`/${slash}`)
  if (send) await page.locator('[data-action="prompt-submit"]').click()
  if (!send) await editor.press("Enter")
  if (slash === "marketplace") {
    const market = page.locator('[data-component="plugin-market"]')
    await expect(market.getByRole("heading", { name: "Plugin marketplace", exact: true })).toBeVisible()
    return market
  }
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
      if (slash === "marketplace") {
        await expect(panel.getByRole("button", { name: "Stodex", exact: true })).toHaveAttribute("aria-pressed", "true")
        await expect(panel.locator('[data-plugin-id="market:stodex/video-agent-kit"]')).toBeVisible()
        await page.locator('[data-action="activity-home"]').click()
      } else {
        await expect(panel.getByRole("tab", { name: "Installed", exact: true })).toHaveAttribute("aria-selected", "true")
        await page.keyboard.press("Escape")
      }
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
    await page.locator(".web-sidebar-actions").getByRole("button", { name: "New session", exact: true }).click()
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

test("Marketplace stays usable with an older skill response and refresh clears the error", async ({ page }) => {
  const state = await setup(page)
  state.skillResponse = {}
  const market = await open(page, "marketplace")
  await expect(market.getByRole("alert")).toContainText("skill list")
  await market.getByRole("searchbox").fill("Video Agent Kit")
  await expect(market.locator(".market-row")).toHaveCount(1)
  state.skillResponse = { data: [] }
  await market.getByRole("button", { name: "Refresh plugins" }).click()
  await expect(market.getByRole("alert")).toHaveCount(0)
  await expect(market.locator(".market-row")).toContainText("Video Agent Kit")
})

test("Marketplace lists computer and browser control and hides the rest of the bundled skills", async ({ page }) => {
  const state = await setup(page)
  state.skillResponse = { data: [
    { name: "computer-control", location: "<built-in>" },
    { name: "customize-stodex", location: "/builtin/customize-stodex" },
    { name: "future-internal-skill", location: "<built-in>" },
    { name: "my-notes", location: fixture.directory + "/.stodex/skills/my-notes/SKILL.md" },
  ] }
  const market = await open(page, "marketplace")
  await market.getByRole("button", { name: "Manage plugins", exact: true }).click()
  const manager = market.locator('[data-component="plugin-management"]')
  for (const name of ["Computer control", "Browser control"]) {
    await expect(manager.locator(".market-summary").filter({ hasText: name })).toBeVisible()
  }
  await expect(manager).not.toContainText("customize-stodex")
  await expect(manager).not.toContainText("future-internal-skill")
  const computer = manager.locator('[data-plugin-id="skill:computer-control"] .market-summary')
  await computer.click()
  await expect(market.getByRole("article", { name: "Computer control" })).toBeVisible()
  await page.keyboard.press("Escape")
  await expect(computer).toBeFocused()
  await manager.getByRole("button", { name: "Back to marketplace" }).click()
  await market.getByRole("searchbox").fill("control")
  await expect(market.locator(".market-row")).toHaveCount(2)
  await expect(market.locator(".market-row").getByRole("button", { name: "Install", exact: true })).toHaveCount(0)
  await market.getByRole("searchbox").fill("future-internal-skill")
  await expect(market.locator(".market-row")).toHaveCount(0)
  await market.getByRole("button", { name: "Personal", exact: true }).click()
  await market.getByRole("searchbox").fill("my-notes")
  await expect(market.locator(".market-row")).toHaveCount(1)
})

test("Marketplace keeps a personal listing across navigation and groups editable origins independently", async ({ page }) => {
  const state = await setup(page)
  const market = await open(page, "marketplace")
  const dialog = market.getByRole("dialog")
  await market.getByRole("button", { name: "Market sources", exact: true }).click()
  await market.getByRole("button", { name: "Import existing plugin", exact: true }).click()
  await dialog.getByRole("textbox", { name: "Name", exact: true }).fill("My formatter")
  await dialog.getByLabel("Package name or local path").fill("my-formatter")
  await dialog.getByRole("button", { name: "Import", exact: true }).click()
  await expect(market.locator('[data-plugin-id="my-formatter"]')).toContainText("My formatter")
  await page.locator('[data-action="activity-home"]').click()
  await page.locator('[data-action="activity-plugins"]').click()
  await market.getByRole("button", { name: "Personal", exact: true }).click()
  await expect(market.locator('[data-plugin-id="my-formatter"]')).toContainText("My formatter")
  await market.locator('[data-plugin-id="fixture-plugin"]').locator(".market-summary").click()
  const origins = market.getByRole("article").locator(".market-origin")
  await expect(origins).toHaveCount(2)
  await origins.filter({ hasText: "D:/isolated-user/stodex.json" }).getByRole("button", { name: "Remove" }).click()
  await expect(origins).toHaveCount(1)
  await expect(origins).toContainText(fixture.directory)
  expect(state.writes.map((write) => write.body.source)).toEqual(["D:/isolated-user/stodex.json"])
})

test("Marketplace shows a confirmed install while the server is still loading plugin dependencies", async ({ page }) => {
  const state = await setup(page)
  const market = await open(page, "marketplace")
  const spec = "market:stodex/video-agent-kit"
  const row = market.locator(`[data-plugin-id="${spec}"]`)
  await row.locator(".market-summary").click()
  const install = market.getByRole("article").getByRole("button", { name: "Install", exact: true })
  await expect(install).toBeEnabled()
  const read = Promise.withResolvers<void>()
  const source = fixture.directory + "/.stodex/stodex.json"
  await page.route((url) => url.pathname === "/plugin", async (route) => {
    await read.promise
    return route.fulfill({ json: { directory: fixture.directory, entries: [
      ...state.entries, { spec, source, kind: "server", scope: "project", editable: true },
    ], errors: [] } })
  })
  try {
    await install.click()
    const detail = market.getByRole("article")
    await expect(detail).toContainText("Configuration saved")
    await expect(detail).toContainText(source)
    await expect(detail.getByRole("button", { name: "Remove" })).toHaveCount(0)
    read.resolve()
    await expect(detail.getByRole("button", { name: "Remove" })).toBeEnabled()
    expect(state.writes).toHaveLength(1)
  } finally {
    read.resolve()
  }
})

test("A release opens in a full-page detail and Back restores the same catalog view", async ({ page }) => {
  const state = await setup(page)
  const market = await open(page, "marketplace")
  const search = market.getByRole("searchbox")
  await search.fill("Video Agent Kit")
  const trigger = market.locator('[data-plugin-id="market:stodex/video-agent-kit"] .market-summary')
  await trigger.click()
  const detail = market.getByRole("article", { name: "Video Agent Kit" })
  await expect(detail).toBeVisible()
  await expect(market.getByRole("dialog")).toHaveCount(0)
  await expect(search).toBeHidden()
  await expect(detail.locator('[data-contribution="skills"] li')).toHaveCount(1)
  await expect(detail.locator('[data-contribution="commands"] li')).toHaveCount(1)
  await expect(detail.locator('[data-contribution="agents"], [data-contribution="mcp"]')).toHaveCount(0)
  await expect(detail.getByText("tsttkx")).toBeVisible()
  await expect(detail.getByRole("button", { name: "Install", exact: true })).toBeEnabled()
  for (const width of [390, 900, 1440]) {
    await page.setViewportSize({ width, height: 850 })
    await expect.poll(() => detail.evaluate((article) => {
      const rect = article.parentElement!.getBoundingClientRect()
      const body = article.getBoundingClientRect()
      return Math.max(Math.abs(body.left - rect.left - (rect.right - body.right)), body.width - 848,
        Math.abs(article.querySelector("h1")!.getBoundingClientRect().left - body.left),
        Math.abs(article.querySelector(".market-detail-action")!.getBoundingClientRect().right - body.right))
    })).toBeLessThanOrEqual(1)
  }
  await market.getByRole("navigation", { name: "Breadcrumb" }).getByRole("button", { name: "Back to marketplace" }).click()
  await expect(trigger).toBeFocused()
  await expect(search).toHaveValue("Video Agent Kit")
  await page.goForward()
  await expect(detail).toBeVisible()
  await page.reload()
  await expect(detail).toBeVisible()
  await page.keyboard.press("Escape")
  await expect(market.getByRole("heading", { name: "Plugin marketplace", exact: true })).toBeVisible()
  expect(state.writes).toHaveLength(0)
  expect(state.executions).toHaveLength(0)
})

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
    const market = await open(page, "marketplace")
    gate.resolve()
    await expect(market.getByRole("button", { name: "Stodex", exact: true })).toHaveAttribute("aria-pressed", "true")
    await expect(market).not.toContainText("Fixture plugin write rejected")
  } finally {
    gate.resolve()
  }
})
