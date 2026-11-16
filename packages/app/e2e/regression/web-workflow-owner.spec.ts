import { expect, test, type Page } from "@playwright/test"
import type { DynamicWorkflowRunProgress } from "@stodex-ai/sdk/v2/client"
import { base64Encode } from "@stodex-ai/core/util/encode"
import { fixture } from "../smoke/session-timeline.fixture"
import { session, sessionID } from "../performance/timeline-stability/fixture"
import { mockStodexServer } from "../utils/mock-server"

const otherID = "ses_workflow_owner_other"
const href = (id: string) => `/server/${base64Encode(fixture.serverKey)}/session/${id}`

test("Workflow closes its captured host panel when browser Back changes the session", async ({ page }) => {
  const state = await setup(page)
  const panel = await open(page)
  await panel.locator('[data-run-id="owner-audit"]').click()
  await expect(panel.getByRole("button", { name: "Pause", exact: true })).toBeVisible()
  await page.goBack()
  await expect(page).toHaveURL(href(otherID))
  await expect(panel).toHaveCount(0)
  const current = await open(page)
  await expect(current.locator('[data-run-id="other-audit"]')).toBeVisible()
  await expect(current).not.toContainText("owner-audit")
  expect(state.writes).toEqual([])
})

test("a pending Workflow list cannot return after switching hosts or replace the next panel", async ({ page }) => {
  const state = await setup(page, "list")
  try {
    const panel = await open(page)
    await expect.poll(() => state.held).toBe(1)
    await page.goBack()
    await expect(page).toHaveURL(href(otherID))
    await expect(panel).toHaveCount(0)
    const current = await open(page)
    await expect(current.locator('[data-run-id="other-audit"]')).toBeVisible()
    state.release.resolve()
    await state.finished.promise
    await frames(page)
    await expect(current.locator('[data-run-id="other-audit"]')).toBeVisible()
    await expect(current).not.toContainText("owner-audit")
    expect(state.writes).toEqual([])
  } finally {
    state.release.resolve()
  }
})

test("a late Workflow save cannot refresh commands or close the new host panel", async ({ page }) => {
  const state = await setup(page, "save")
  try {
    const panel = await open(page)
    await panel.locator('[data-run-id="owner-audit"]').click()
    await panel.getByRole("button", { name: "Save Workflow", exact: true }).click()
    await panel.locator("form input").fill("saved-owner-audit")
    await panel.locator("form").getByRole("button", { name: "Save Workflow", exact: true }).click()
    await expect.poll(() => state.held).toBe(1)
    await page.goBack()
    await expect(page).toHaveURL(href(otherID))
    await expect(panel).toHaveCount(0)
    const current = await open(page)
    await expect(current.locator('[data-run-id="other-audit"]')).toBeVisible()
    const commands = state.commandReads
    state.release.resolve()
    await state.finished.promise
    await frames(page)
    await expect(current.locator('[data-run-id="other-audit"]')).toBeVisible()
    expect(state.commandReads).toBe(commands)
    expect(state.writes).toEqual([
      {
        path: "/experimental/dynamic-workflow/save",
        sessionID,
        runId: "owner-audit",
        name: "saved-owner-audit",
        scope: "project",
      },
    ])
  } finally {
    state.release.resolve()
  }
})

async function setup(page: Page, hold?: "list" | "save") {
  const state = {
    held: 0,
    commandReads: 0,
    writes: [] as Record<string, unknown>[],
    release: Promise.withResolvers<void>(),
    finished: Promise.withResolvers<void>(),
  }
  const sessions = [session(), session({ id: otherID, title: "Other workflow host" })]
  const runs: DynamicWorkflowRunProgress[] = sessions.map((item, index) => ({
    runId: index ? "other-audit" : "owner-audit",
    hostSessionID: item.id,
    workflowName: index ? "other-audit" : "owner-audit",
    description: "Review the selected host only",
    status: "running",
    phases: [],
    declaredPhases: [],
    currentPhase: null,
    agents: [],
    agentCount: 0,
    startedAt: 1700000000000,
    updatedAt: 1700000000000,
  }))
  await mockStodexServer(page, {
    directory: sessions[0].directory,
    project: fixture.project,
    provider: fixture.provider,
    sessions,
    pageMessages: () => ({ items: [] }),
  })
  await page.route(
    (url) => url.pathname === "/experimental/coordinator/state",
    async (route) => {
      if (hold === "list" && new URL(route.request().url()).searchParams.get("sessionID") === sessionID) {
        state.held++
        await state.release.promise
        await route.fulfill({ json: { tasks: [], jobs: [], executions: [] } }).catch(() => undefined)
        state.finished.resolve()
        return
      }
      return route.fulfill({ json: { tasks: [], jobs: [], executions: [] } })
    },
  )
  await page.route(
    (url) => url.pathname === "/experimental/dynamic-workflow/state",
    (route) => route.fulfill({ json: { runs, named: [] } }),
  )
  await page.route(
    (url) => url.pathname === "/command",
    (route) => {
      state.commandReads++
      return route.fulfill({ json: [] })
    },
  )
  await page.route(
    (url) => /\/experimental\/(?:dynamic-workflow|coordinator)\/(?:control|save|relaunch)$/.test(url.pathname),
    async (route) => {
      state.writes.push({ path: new URL(route.request().url()).pathname, ...route.request().postDataJSON() })
      if (hold === "save") {
        state.held++
        await state.release.promise
      }
      await route.fulfill({ json: { ok: true, path: ".stodex/workflows/saved-owner-audit.js" } }).catch(() => undefined)
      state.finished.resolve()
    },
  )
  await page.route(
    (url) => url.pathname === "/teams",
    (route) => route.fulfill({ json: [] }),
  )
  await page.route(
    (url) => /^\/api\/session\/[^/]+\/agent-tasks$/.test(url.pathname),
    (route) => route.fulfill({ json: { data: [] } }),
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
  await page.goto(href(otherID))
  await expect(page.locator('[data-component="prompt-input"]')).toBeVisible()
  await page
    .locator(
      `[data-component="web-session-history"] a[data-action="history-session-select"][href="${href(sessionID)}"]`,
    )
    .click()
  await expect(page).toHaveURL(href(sessionID))
  return state
}

async function open(page: Page) {
  const editor = page.locator('[data-component="prompt-input"]')
  await editor.fill("/workflow")
  await editor.press("Enter")
  const panel = page.locator('[data-component="web-subagents"]')
  await expect(panel).toBeVisible()
  return panel
}

async function frames(page: Page) {
  await page.evaluate(
    () => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))),
  )
}
