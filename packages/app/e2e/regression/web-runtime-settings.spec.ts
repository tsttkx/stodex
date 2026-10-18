import { expect, test, type Page } from "@playwright/test"
import { base64Encode } from "@stodex-ai/core/util/encode"
import { fixture } from "../smoke/session-timeline.fixture"
import { mockStodexServer } from "../utils/mock-server"
import { installSseTransport } from "../utils/sse-transport"

const href = `/server/${base64Encode(fixture.serverKey)}/session/${fixture.sourceID}`

async function setup(page: Page, options: { busy?: boolean; fail?: boolean; delayed?: boolean } = {}) {
  const config = {
    compaction: { auto: true, prune: false },
    snapshot: true,
    autoMemoryEnabled: true,
    model: "stodex/claude-opus-4-6",
  }
  const patches: Record<string, unknown>[] = []
  const prompts: Record<string, unknown>[] = []
  const gate = Promise.withResolvers<void>()
  const transport = await installSseTransport(page, { server: fixture.serverKey })
  await mockStodexServer(page, {
    directory: fixture.directory,
    project: fixture.project,
    provider: fixture.provider,
    sessions: fixture.sessions,
    pageMessages: () => ({ items: [] }),
    sessionStatus: options.busy ? { [fixture.sourceID]: { type: "busy" } } : {},
  })
  await page.route(
    (url) => url.pathname === "/global/config",
    async (route) => {
      if (route.request().method() === "GET") return route.fulfill({ json: config })
      const patch = route.request().postDataJSON()
      patches.push(patch)
      if (options.delayed) await gate.promise
      if (options.fail) return route.fulfill({ status: 503, json: { message: "Settings unavailable" } })
      const compaction = { ...config.compaction, ...patch.compaction }
      Object.assign(config, patch, { compaction })
      return route.fulfill({ json: config })
    },
  )
  await page.route(
    (url) => /^\/api\/session\/[^/]+\/(model|agent|prompt)$/.test(url.pathname),
    async (route) => {
      if (new URL(route.request().url()).pathname.endsWith("/prompt")) prompts.push(route.request().postDataJSON())
      return route.fulfill({ json: { data: true } })
    },
  )
  await page.addInitScript(
    ({ server, id }) => {
      if (!localStorage.getItem("settings.v3"))
        localStorage.setItem("settings.v3", JSON.stringify({ general: { newLayoutDesigns: true, followup: "steer" } }))
      localStorage.setItem(
        "stodex.window.browser.dat:tabs",
        JSON.stringify([{ type: "session", server, sessionId: id }]),
      )
    },
    { server: fixture.serverKey, id: fixture.sourceID },
  )
  await page.goto(href)
  await transport.waitForConnection()
  return { config, patches, prompts, gate, transport }
}

async function openSettings(page: Page) {
  await page.locator(".web-rail").getByRole("button", { name: "Settings", exact: true }).click()
  await expect(page.locator(".web-runtime-settings")).toBeVisible()
}

test("general switches have accessible names and preserve local choices after reload", async ({ page }) => {
  await setup(page)
  await openSettings(page)
  for (const control of await page.getByRole("dialog").getByRole("switch").all())
    await expect(control).toHaveAccessibleName(/\S/)
  const toggle = page.locator('[data-action="settings-feed-reasoning-summaries"]').getByRole("switch")
  const before = await toggle.isChecked()
  await toggle.press("Space")
  await page.reload()
  await openSettings(page)
  await expect(page.locator('[data-action="settings-feed-reasoning-summaries"]').getByRole("switch")).toBeChecked({
    checked: !before,
  })
})

test("Web settings save real configuration patches and restore after reload without replacing unrelated configuration", async ({
  page,
}) => {
  const state = await setup(page)
  await openSettings(page)
  for (const label of ["Auto Compact Context", "File Checkpointing", "Auto Memory"]) {
    const toggle = page.getByRole("switch", { name: label, exact: true })
    await expect(toggle).toBeChecked()
    await page
      .locator('[data-component="switch"]')
      .filter({ has: toggle })
      .locator('[data-slot="switch-control"]')
      .click()
    await expect(toggle).not.toBeChecked()
  }
  expect(state.patches).toEqual([{ compaction: { auto: false } }, { snapshot: false }, { autoMemoryEnabled: false }])
  expect(state.config.compaction.prune).toBe(false)
  expect(state.config.model).toBe("stodex/claude-opus-4-6")
  await page.reload()
  await openSettings(page)
  for (const label of ["Auto Compact Context", "File Checkpointing", "Auto Memory"]) {
    await expect(page.getByRole("switch", { name: label, exact: true })).not.toBeChecked()
  }
})

test("failed configuration writes retain confirmed values and report failure", async ({ page }) => {
  const state = await setup(page, { fail: true })
  await openSettings(page)
  const toggle = page.getByRole("switch", { name: "Auto Compact Context", exact: true })
  await toggle.press("Space")
  await expect(
    page
      .locator('[data-component="settings-v2-row"]')
      .filter({ has: page.locator('[data-web-setting="autoCompact"]') }),
  ).toContainText("Save failed")
  await expect(toggle).toBeChecked()
  await expect(toggle).toBeEnabled()
  expect(state.config.compaction.auto).toBe(true)
})

test("writes to different settings are serialized and do not show unconfirmed values", async ({ page }) => {
  const state = await setup(page, { delayed: true })
  await openSettings(page)
  const compact = page.getByRole("switch", { name: "Auto Compact Context", exact: true })
  const memory = page.getByRole("switch", { name: "Auto Memory", exact: true })
  await compact.press("Space")
  await memory.press("Space")
  await expect(compact).toBeDisabled()
  await expect(memory).toBeDisabled()
  expect(state.patches).toEqual([{ compaction: { auto: false } }])
  await expect(compact).toBeChecked()
  state.gate.resolve()
  await expect(compact).not.toBeChecked()
  await expect(memory).not.toBeChecked()
  expect(state.patches).toEqual([{ compaction: { auto: false } }, { autoMemoryEnabled: false }])
})

test("busy queue preference survives reload, defers provider admission, and Send now releases the real prompt", async ({
  page,
}) => {
  const state = await setup(page, { busy: true })
  await openSettings(page)
  await page.locator('[data-web-setting="busySend"]').getByRole("button").click()
  await page.getByRole("option", { name: "Queue", exact: true }).click()
  await page.getByRole("dialog", { name: "Settings" }).getByRole("button", { name: "Close", exact: true }).click()
  await expect(page.getByRole("dialog", { name: "Settings" })).toHaveCount(0)
  await page.reload()
  await openSettings(page)
  await expect(page.locator('[data-web-setting="busySend"]').getByRole("button")).toContainText("Queue")
  await page.keyboard.press("Escape")
  const editor = page.locator('[data-component="prompt-input"]')
  await editor.fill("Queue this follow-up while the current task is running.")
  await editor.press("Enter")
  const dock = page.locator('[data-component="session-followup-dock"]')
  await expect(dock).toContainText("Queue this follow-up")
  expect(state.prompts).toEqual([])
  await dock.getByRole("button", { name: "Send now", exact: true }).click()
  await expect.poll(() => state.prompts.length).toBe(1)
  expect(state.prompts[0].delivery).toBe("steer")
  await expect(dock).toHaveCount(0)
})

test("busy queue drains at idle and immediate mode admits a follow-up while busy", async ({ page }) => {
  const state = await setup(page, { busy: true })
  await openSettings(page)
  await page.locator('[data-web-setting="busySend"]').getByRole("button").click()
  await page.getByRole("option", { name: "Queue", exact: true }).click()
  await page.getByRole("dialog", { name: "Settings" }).getByRole("button", { name: "Close", exact: true }).click()
  await expect(page.getByRole("dialog", { name: "Settings" })).toHaveCount(0)
  const editor = page.locator('[data-component="prompt-input"]')
  await editor.fill("Wait until idle.")
  await editor.press("Enter")
  await expect(page.locator('[data-component="session-followup-dock"]')).toContainText("Wait until idle.")
  expect(state.prompts).toEqual([])
  await state.transport.send({
    directory: fixture.directory,
    payload: { type: "session.status", properties: { sessionID: fixture.sourceID, status: { type: "idle" } } },
  })
  await expect.poll(() => state.prompts.length).toBe(1)
  await openSettings(page)
  await page.locator('[data-web-setting="busySend"]').getByRole("button").click()
  await page.getByRole("option", { name: "Inject into current turn", exact: true }).click()
  await page.getByRole("dialog", { name: "Settings" }).getByRole("button", { name: "Close", exact: true }).click()
  await expect(page.getByRole("dialog", { name: "Settings" })).toHaveCount(0)
  await state.transport.send({
    directory: fixture.directory,
    payload: { type: "session.status", properties: { sessionID: fixture.sourceID, status: { type: "busy" } } },
  })
  await editor.fill("Steer the current task now.")
  await editor.press("Enter")
  await expect.poll(() => state.prompts.length).toBe(2)
  expect(state.prompts[1].delivery).toBe("steer")
  await expect(page.locator('[data-component="session-followup-dock"]')).toHaveCount(0)
})

test("failed MCP connection exposes a recovery action and keeps diagnostic details collapsible", async ({ page }) => {
  await setup(page)
  await page.route(
    (url) => url.pathname === "/mcp",
    (route) =>
      route.fulfill({
        json: {
          "example-server": { status: "failed", error: "MCP error -32000: Connection closed" },
        },
      }),
  )
  await openSettings(page)
  await page.getByRole("tab", { name: "MCP", exact: true }).click()
  const row = page.locator('[data-component="settings-v2-row"]').filter({ hasText: "example-server" })
  await expect(row).toContainText("Connection failed. Retry")
  await expect(row.getByRole("button", { name: "Retry", exact: true })).toBeEnabled()
  await expect(row.locator("details p")).toBeHidden()
  await row.locator("summary").click()
  await expect(row.locator("details p")).toHaveText("MCP error -32000: Connection closed")
})
