import { expect, test, type Page } from "@playwright/test"
import type { CoordinatorRunSnapshot, SessionStatus } from "@stodex-ai/sdk/v2"
import { base64Encode } from "@stodex-ai/core/util/encode"
import { fixture } from "../smoke/session-timeline.fixture"
import { session, sessionID } from "../performance/timeline-stability/fixture"
import { mockStodexServer } from "../utils/mock-server"

const childID = "ses_static_planning_idle"
const runID = "static-paused-audit"
const href = `/server/${base64Encode(fixture.serverKey)}/session/${sessionID}`

test("a cold paused Static Workflow with stale planning metadata offers Resume to its real execution", async ({
  page,
}) => {
  const state = await setup(page)
  const panel = await open(page)
  const row = panel.locator(`[data-run-id="${runID}"]`)
  await expect(row).toContainText("Paused")
  await expect(row).toContainText("0/1 Agents")
  await row.click()
  await expect(panel.getByRole("button", { name: "Pause", exact: true })).toHaveCount(0)
  await panel.getByRole("button", { name: "Resume", exact: true }).click()
  await expect
    .poll(() => state.writes)
    .toEqual([
      {
        sessionID,
        executionID: runID,
        action: "resume",
        allowUnchanged: true,
        reason: "resume from Workflow panel",
      },
    ])
  await expect(page).toHaveURL(href)
})

for (const type of ["busy", "retry"] as const) {
  test(`fresh idle status replaces cached ${type} planning without an idle SSE event`, async ({ page }) => {
    const state = await setup(page, type)
    const panel = await open(page)
    const row = panel.locator(`[data-run-id="${runID}"]`)
    await expect(row).toContainText("Running")
    await row.click()
    await expect(panel.getByRole("button", { name: "Pause", exact: true })).toBeVisible()
    // No event updates the cached child status. The next real HTTP read is authoritative.
    state.statuses = {}
    await expect(panel.getByRole("button", { name: "Resume", exact: true })).toBeVisible({ timeout: 12_000 })
    await expect(panel.getByRole("button", { name: "Pause", exact: true })).toHaveCount(0)
    expect(state.writes).toEqual([])
  })
}

test("durable completed planning remains terminal despite a stale busy snapshot", async ({ page }) => {
  await setup(page, "busy", "completed")
  const panel = await open(page)
  const row = panel.locator(`[data-run-id="${runID}"]`)
  await expect(row).toContainText("Paused")
  await expect(row).toContainText("1/1 Agents")
  await row.click()
  await expect(panel.getByRole("button", { name: "Resume", exact: true })).toBeVisible()
  await expect(panel.getByRole("button", { name: "Pause", exact: true })).toHaveCount(0)
})

async function setup(page: Page, live?: "busy" | "retry", metadata = "running") {
  const state = {
    statuses: (live
      ? { [childID]: live === "busy" ? { type: "busy" } : { type: "retry", attempt: 1, message: "Retrying", next: 10 } }
      : {}) as Record<string, SessionStatus>,
    writes: [] as Record<string, unknown>[],
  }
  const child = session({
    id: childID,
    parentID: sessionID,
    title: "Static planning coordinator",
    metadata: { staticWorkflow: { executionID: runID, role: "coordinator", status: metadata } },
  })
  const coordinator: CoordinatorRunSnapshot = {
    execution: {
      id: runID,
      label: runID,
      description: "Planning stopped before execution approval",
      status: "paused",
      graphRevision: 1,
      createdAt: 1700000000000,
    },
    tasks: [],
    jobs: [],
  }
  await mockStodexServer(page, {
    directory: session().directory,
    project: fixture.project,
    provider: fixture.provider,
    sessions: [session(), child],
    pageMessages: () => ({ items: [] }),
  })
  await page.route(
    (url) => url.pathname === "/session/status",
    (route) => route.fulfill({ json: state.statuses }),
  )
  await page.route(
    (url) => url.pathname === `/session/${sessionID}/children`,
    (route) => route.fulfill({ json: [child] }),
  )
  await page.route(
    (url) => url.pathname === "/experimental/coordinator/state",
    (route) => route.fulfill({ json: { ...coordinator, executions: [coordinator] } }),
  )
  await page.route(
    (url) => url.pathname === "/experimental/dynamic-workflow/state",
    (route) => route.fulfill({ json: { runs: [], named: [] } }),
  )
  await page.route(
    (url) => url.pathname === "/session/usage",
    (route) => route.fulfill({ json: {} }),
  )
  await page.route(
    (url) => url.pathname === "/experimental/coordinator/control",
    (route) => {
      state.writes.push(route.request().postDataJSON())
      coordinator.execution.status = "active"
      return route.fulfill({ json: { ok: true } })
    },
  )
  await page.addInitScript(() => {
    localStorage.setItem("settings.v3", JSON.stringify({ general: { newLayoutDesigns: true } }))
    localStorage.setItem("stodex.global.dat:language", JSON.stringify({ locale: "en" }))
  })
  await page.goto(href)
  await expect(page.locator('[data-component="prompt-input"]')).toBeVisible()
  return state
}

async function open(page: Page) {
  const editor = page.locator('[data-component="prompt-input"]')
  await editor.fill("/workflow")
  await editor.press("Enter")
  const panel = page.locator('[data-component="web-workflows"]')
  await expect(panel).toBeVisible()
  return panel
}
