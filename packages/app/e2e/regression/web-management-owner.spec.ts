import { expect, test, type Page } from "@playwright/test"
import { base64Encode } from "@stodex-ai/core/util/encode"
import { fixture } from "../smoke/session-timeline.fixture"
import { session, sessionID } from "../performance/timeline-stability/fixture"
import { mockStodexServer } from "../utils/mock-server"
import { expandHistorySession } from "../utils/history-navigation"

const otherID = "ses_management_owner_other"
const href = (id: string) => `/server/${base64Encode(fixture.serverKey)}/session/${id}`
const selectors = {
  permissions: '[data-component="web-permissions"]',
  plugins: '[data-component="web-plugins"]',
  status: '[data-component="web-status"]',
  skills: '[data-component="settings-skills"]',
  mcp: '[data-component="web-mcp-command"]',
}

for (const command of ["permissions", "plugins", "status", "skills"] as const) {
  test(`/${command} closes its captured directory on browser Back without closing the next panel`, async ({ page }) => {
    const state = await setup(page)
    const panel = await open(page, command)
    await expect(panel).toContainText(
      command === "skills" ? "owner-audit" : command === "status" ? "cwd" : session().directory,
    )
    await page.goBack()
    await expect(page).toHaveURL(href(otherID))
    await expect(panel).toHaveCount(0)
    const next = await open(page, command)
    await expect(next).toBeVisible()
    expect(state.writes).toEqual([])
  })
}

test("a permission save awaiting its fresh source cannot PATCH after leaving its host", async ({ page }) => {
  const state = await setup(page)
  try {
    const panel = await open(page, "permissions")
    await panel.locator('[data-action="permission-add"]').click()
    await panel.getByLabel("Permission rule", { exact: true }).fill("Bash(git:*)")
    await panel.getByRole("button", { name: "Continue", exact: true }).click()
    state.hold = "permission"
    await panel.locator('[data-save-source="localSettings"]').click()
    await expect.poll(() => state.held).toBe(1)
    await page.goBack()
    await expect(page).toHaveURL(href(otherID))
    await expect(panel).toHaveCount(0)
    await open(page, "plugins")
    state.release.resolve()
    await state.finished.promise
    await frames(page)
    await expect(page.locator(selectors.plugins)).toBeVisible()
    expect(state.writes).toEqual([])
  } finally {
    state.release.resolve()
  }
})

test("a pending Status diagnostic cannot return over the next host's plugin panel", async ({ page }) => {
  const state = await setup(page)
  try {
    state.hold = "status"
    const panel = await open(page, "status")
    await expect.poll(() => state.held).toBe(1)
    await page.goBack()
    await expect(page).toHaveURL(href(otherID))
    await expect(panel).toHaveCount(0)
    await open(page, "plugins")
    state.release.resolve()
    await state.finished.promise
    await frames(page)
    await expect(panel).toHaveCount(0)
    await expect(page.locator(selectors.plugins)).toBeVisible()
    expect(state.writes).toEqual([])
  } finally {
    state.release.resolve()
  }
})

for (const action of ["plugins", "skills"] as const) {
  test(`a late ${action} write cannot refresh the previous directory or close its replacement`, async ({ page }) => {
    const state = await setup(page)
    try {
      const panel = await open(page, action)
      state.hold = action
      if (action === "plugins") await panel.getByRole("button", { name: "Reload plugins", exact: true }).click()
      if (action === "skills") await panel.locator('[data-skill-name="owner-audit"]').click()
      await expect.poll(() => state.held).toBe(1)
      await page.goBack()
      await expect(page).toHaveURL(href(otherID))
      await expect(panel).toHaveCount(0)
      await open(page, "status")
      const before = { commands: state.commands, agents: state.agents, plugins: state.plugins }
      state.release.resolve()
      await state.finished.promise
      await frames(page)
      await expect(page.locator(selectors.status)).toBeVisible()
      expect({ commands: state.commands, agents: state.agents, plugins: state.plugins }).toEqual(before)
      expect(state.writes).toEqual([
        action === "plugins"
          ? { path: "/config/reload-plugins", body: null }
          : { path: "/api/skill/mode", body: { name: "owner-audit", mode: "name-only" } },
      ])
    } finally {
      state.release.resolve()
    }
  })
}

test("captured Skills MCP settings cannot enable a server after a late project approval read", async ({ page }) => {
  const state = await setup(page)
  try {
    await open(page, "skills")
    await page.getByRole("tab", { name: "MCP", exact: true }).click()
    const panel = page.locator('[data-component="settings-mcp"]')
    const toggle = panel.getByRole("switch", { name: "owner-mcp", exact: true })
    await expect(toggle).toBeVisible()
    state.hold = "mcp"
    await panel
      .getByRole("switch", { name: "owner-mcp", exact: true })
      .locator("..")
      .locator('[data-slot="switch-control"]')
      .click()
    await expect.poll(() => state.held).toBe(1)
    await page.goBack()
    await expect(page).toHaveURL(href(otherID))
    await expect(panel).toHaveCount(0)
    await open(page, "plugins")
    state.release.resolve()
    await state.finished.promise
    await frames(page)
    await expect(page.locator(selectors.plugins)).toBeVisible()
    expect(state.writes).toEqual([])
  } finally {
    state.release.resolve()
  }
})

test("the MCP project approval secondary page retains the original Skills route owner", async ({ page }) => {
  const state = await setup(page)
  state.approval = true
  await open(page, "skills")
  await page.getByRole("tab", { name: "MCP", exact: true }).click()
  await page
    .locator('[data-component="settings-mcp"]')
    .getByRole("switch", { name: "owner-mcp", exact: true })
    .locator("..")
    .locator('[data-slot="switch-control"]')
    .click()
  await expect(page.locator('[data-component="mcp-project-approval"]')).toBeVisible()
  await expect(page.locator(selectors.skills)).toHaveCount(0)
  await page.goBack()
  await expect(page).toHaveURL(href(otherID))
  await expect(page.locator(selectors.mcp)).toHaveCount(0)
  await open(page, "plugins")
  expect(state.writes).toEqual([])
})

test("an approved MCP request completing after host change cannot resume its pending enable", async ({ page }) => {
  const state = await setup(page)
  try {
    state.approval = true
    await open(page, "skills")
    await page.getByRole("tab", { name: "MCP", exact: true }).click()
    await page
      .locator('[data-component="settings-mcp"]')
      .getByRole("switch", { name: "owner-mcp", exact: true })
      .locator("..")
      .locator('[data-slot="switch-control"]')
      .click()
    const approval = page.locator('[data-component="mcp-project-approval"]')
    await expect(approval).toBeVisible()
    state.hold = "approval"
    await approval.getByRole("button", { name: "Use this MCP server", exact: true }).click()
    await expect.poll(() => state.held).toBe(1)
    await page.goBack()
    await expect(page).toHaveURL(href(otherID))
    await expect(page.locator(selectors.mcp)).toHaveCount(0)
    await open(page, "plugins")
    const reads = state.mcpReads
    state.release.resolve()
    await state.finished.promise
    await frames(page)
    await expect(page.locator(selectors.plugins)).toBeVisible()
    expect(state.mcpReads).toBe(reads)
    expect(state.writes).toEqual([{ path: "/mcp/project", body: { name: "owner-mcp", choice: "yes" } }])
  } finally {
    state.release.resolve()
  }
})

test("direct MCP enable command cannot mutate after a pending read outlives its host", async ({ page }) => {
  const state = await setup(page)
  try {
    state.hold = "mcp"
    const editor = page.locator('[data-component="prompt-input"]')
    await editor.fill("/mcp enable owner-mcp")
    await editor.press("Enter")
    await expect(page.locator(selectors.mcp)).toBeVisible()
    await expect.poll(() => state.held).toBe(1)
    await page.goBack()
    await expect(page).toHaveURL(href(otherID))
    await expect(page.locator(selectors.mcp)).toHaveCount(0)
    await open(page, "plugins")
    state.release.resolve()
    await state.finished.promise
    await frames(page)
    await expect(page.locator(selectors.plugins)).toBeVisible()
    expect(state.writes).toEqual([])
  } finally {
    state.release.resolve()
  }
})

test("Status closes when browser Back leaves SessionLayout for the home page", async ({ page }) => {
  const state = await setup(page, true)
  const panel = await open(page, "status")
  await expect(panel).toContainText("cwd")
  await page.goBack()
  await expect(page).toHaveURL(/\/new-session(?:\?|$)/)
  await expect(panel).toHaveCount(0)
  expect(state.writes).toEqual([])
})

test("a pending MCP enable cannot survive leaving SessionLayout for the home page", async ({ page }) => {
  const state = await setup(page, true)
  try {
    state.hold = "mcp"
    const editor = page.locator('[data-component="prompt-input"]')
    await editor.fill("/mcp enable owner-mcp")
    await editor.press("Enter")
    await expect(page.locator(selectors.mcp)).toBeVisible()
    await expect.poll(() => state.held).toBe(1)
    await page.goBack()
    await expect(page).toHaveURL(/\/new-session(?:\?|$)/)
    await expect(page.locator(selectors.mcp)).toHaveCount(0)
    state.release.resolve()
    await state.finished.promise
    await frames(page)
    expect(state.writes).toEqual([])
  } finally {
    state.release.resolve()
  }
})

test("a late MCP module import cannot replace the new host's plugin panel after disposal", async ({ page }) => {
  const state = await setup(page, true)
  const arrived = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const finished = Promise.withResolvers<void>()
  const module = { url: "" }
  await page.route(
    (url) => /\/assets\/dialog-select-mcp-[^/]+\.js$/.test(url.pathname),
    async (route) => {
      module.url = route.request().url()
      const response = await route.fetch()
      arrived.resolve()
      await release.promise
      await route.fulfill({ response }).catch(() => undefined)
      finished.resolve()
    },
  )
  try {
    const editor = page.locator('[data-component="prompt-input"]')
    await editor.fill("/mcp")
    await editor.press("Enter")
    await arrived.promise
    await expect(page.locator(selectors.mcp)).toHaveCount(0)
    await page.goBack()
    await expect(page).toHaveURL(/\/new-session(?:\?|$)/)
    const historySessionLink = page.locator(
      `[data-component="web-session-history"] a[data-action="history-session-select"][href="${href(otherID)}"]`,
    )
    await expandHistorySession(historySessionLink)
    await historySessionLink.click()
    await expect(page).toHaveURL(href(otherID))
    await open(page, "plugins")
    release.resolve()
    await finished.promise
    // Await the actual ESM graph; SSE keeps the page from becoming network-idle.
    await page.evaluate(async (url) => {
      await import(url)
    }, module.url)
    await frames(page)
    await expect(page.locator(selectors.plugins)).toBeVisible()
    await expect(page.locator(selectors.mcp)).toHaveCount(0)
    expect(state.writes).toEqual([])
  } finally {
    release.resolve()
  }
})

test("a fallback permission directory picker and its pending listing close with the captured host", async ({
  page,
}) => {
  const state = await setup(page)
  try {
    const panel = await open(page, "permissions")
    await panel.getByRole("tab", { name: "Workspace", exact: true }).click()
    state.hold = "directory"
    await panel.getByRole("button", { name: "Add directory…", exact: true }).click()
    const picker = page.locator(".directory-picker-v2")
    await expect(picker).toBeVisible()
    await expect.poll(() => state.held).toBe(1)
    await page.goBack()
    await expect(page).toHaveURL(href(otherID))
    await expect(picker).toHaveCount(0)
    await expect(panel).toHaveCount(0)
    await open(page, "plugins")
    state.release.resolve()
    await state.finished.promise
    await frames(page)
    await expect(page.locator(selectors.plugins)).toBeVisible()
    await expect(picker).toHaveCount(0)
    expect(state.writes).toEqual([])
  } finally {
    state.release.resolve()
  }
})

async function setup(page: Page, home = false) {
  const state = {
    hold: "" as "" | "permission" | "plugins" | "skills" | "mcp" | "status" | "approval" | "directory",
    approval: false,
    mcpReads: 0,
    held: 0,
    commands: 0,
    agents: 0,
    plugins: 0,
    writes: [] as { path: string; body: unknown }[],
    release: Promise.withResolvers<void>(),
    finished: Promise.withResolvers<void>(),
  }
  const sessions = [
    session(),
    session({ id: otherID, title: "Other directory host", directory: `${session().directory}-other` }),
  ]
  const skill = {
    content: "# Owner audit",
    name: "owner-audit",
    description: "Read-only owner review",
    location: `${session().directory}/.stodex/skills/owner-audit/SKILL.md`,
    mode: "on",
  }
  await mockStodexServer(page, {
    directory: sessions[0].directory,
    project: fixture.project,
    provider: fixture.provider,
    sessions,
    pageMessages: () => ({ items: [] }),
  })
  await page.route(
    (url) => /^\/api\/session\/[^/]+$/.test(url.pathname),
    async (route) => {
      const current = sessions.find((item) => item.id === new URL(route.request().url()).pathname.split("/").at(-1))
      if (!current) return route.fulfill({ status: 404 })
      await route.fulfill({
        json: {
          data: {
            id: current.id,
            title: current.title,
            projectID: current.projectID,
            time: current.time,
            location: { directory: current.directory },
            cost: 0,
            tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
          },
        },
      })
    },
  )
  await page.route(
    (url) =>
      url.pathname.startsWith("/config/permission-source/") ||
      url.pathname.startsWith("/mcp") ||
      [
        "/api/permission/saved",
        "/plugin",
        "/config/reload-plugins",
        "/api/skill",
        "/api/skill/mode",
        "/command",
        "/agent",
        "/config/doctor",
        "/file",
      ].includes(url.pathname),
    async (route) => {
      const request = route.request()
      const path = new URL(request.url()).pathname
      const write = !["GET", "HEAD", "OPTIONS"].includes(request.method())
      if (write) state.writes.push({ path, body: request.postData() ? request.postDataJSON() : null })
      const held =
        (state.hold === "permission" && path.endsWith("/localSettings")) ||
        (state.hold === "plugins" && path === "/config/reload-plugins") ||
        (state.hold === "skills" && path === "/api/skill/mode") ||
        (state.hold === "status" && path === "/config/doctor") ||
        (state.hold === "approval" && path === "/mcp/project" && write) ||
        (state.hold === "directory" && path === "/file") ||
        (state.hold === "mcp" && path === "/mcp/project")
      if (held) {
        state.held++
        await state.release.promise
      }
      if (path === "/mcp/project" && write) state.approval = false
      if (path.startsWith("/mcp") && !write) state.mcpReads++
      const json =
        path === "/mcp"
          ? { "owner-mcp": { status: "disabled" } }
          : path === "/mcp/project"
            ? write
              ? true
              : {
                  pending: state.approval
                    ? [{ name: "owner-mcp", configPath: `${session().directory}/.mcp.json` }]
                    : [],
                  errors: [],
                }
            : path.startsWith("/config/permission-source/")
              ? { permission: { read: "ask" }, permissionMode: "plan" }
              : path === "/plugin"
                ? { directory: session().directory, entries: [], errors: [] }
                : path === "/api/skill" || path === "/api/skill/mode"
                  ? { data: [skill] }
                  : path === "/api/permission/saved"
                    ? { data: [] }
                    : path === "/config/doctor"
                      ? {
                          installationType: "fixture",
                          installationPath: "D:/fixture",
                          ripgrepStatus: { working: true },
                          warnings: [],
                          pluginErrors: [],
                          agentParseErrors: [],
                        }
                      : []
      if (path === "/command") state.commands++
      if (path === "/agent") state.agents++
      if (path === "/plugin") state.plugins++
      await route.fulfill(path === "/config/reload-plugins" ? { status: 204 } : { json }).catch(() => undefined)
      if (held) state.finished.resolve()
    },
  )
  await page.addInitScript(
    ({ server, ids }) => {
      localStorage.setItem("settings.v3", JSON.stringify({ general: { newLayoutDesigns: true } }))
      localStorage.setItem("stodex.global.dat:language", JSON.stringify({ locale: "en" }))
      localStorage.setItem(
        "stodex.window.browser.dat:tabs",
        JSON.stringify(ids.map((id) => ({ type: "session", server, sessionId: id }))),
      )
    },
    { server: fixture.serverKey, ids: sessions.map((item) => item.id) },
  )
  await page.goto(home ? "/" : href(otherID))
  if (!home) await expect(page.locator('[data-component="prompt-input"]')).toBeVisible()
  const historySessionLink = page.locator(
    `[data-component="web-session-history"] a[data-action="history-session-select"][href="${href(sessionID)}"]`,
  )
  await expandHistorySession(historySessionLink)
  await historySessionLink.click()
  await expect(page).toHaveURL(href(sessionID))
  return state
}

async function open(page: Page, command: keyof typeof selectors) {
  const editor = page.locator('[data-component="prompt-input"]')
  await editor.fill(`/${command}`)
  await editor.press("Enter")
  const panel = page.locator(selectors[command])
  await expect(panel).toBeVisible()
  return panel
}

async function frames(page: Page) {
  await page.evaluate(
    () => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))),
  )
}
