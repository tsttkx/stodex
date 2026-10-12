import { expect, test } from "@playwright/test"
import type { CoordinatorRunSnapshot } from "@stodex-ai/sdk/v2"
import { base64Encode } from "@stodex-ai/core/util/encode"
import { fixture } from "../smoke/session-timeline.fixture"
import { session, sessionID } from "../performance/timeline-stability/fixture"
import { mockStodexServer } from "../utils/mock-server"

for (const stopped of [false, true]) {
  test(`Static phase preserves blocked task outcome despite three completed Agent attempts (history=${stopped})`, async ({
    page,
  }) => {
    const run: CoordinatorRunSnapshot = {
      execution: {
        id: "static-phase-outcome",
        label: "static-phase-outcome",
        status: stopped ? "cancelled" : "active",
        graphRevision: 1,
        createdAt: 1700000000000,
      },
      tasks: [
        {
          id: "t-001",
          title: "Inspect evidence",
          status: "blocked",
          stateKind: "blocked",
          retryCount: 1,
          reviewEscalated: true,
          phase: 1,
          phaseName: "Audit",
          dependencies: [],
          blockedCode: "production_failed",
          blockedReason: "Protected file changed; retry budget exhausted",
          waitReason: "Protected file changed; retry budget exhausted",
        },
      ],
      jobs: ["worker", "reviewer", "worker"].map((role, index) => ({
        id: `ses_static_attempt_${index}`,
        taskID: "t-001",
        role,
        status: "completed",
        createdAt: 1700000000100 + index * 200,
        startedAt: 1700000000100 + index * 200,
        finishedAt: 1700000000200 + index * 200,
      })),
    }
    const children = run.jobs.map((job) => session({ id: job.id, parentID: sessionID, title: `${job.role} attempt` }))
    await mockStodexServer(page, {
      sessions: [session(), ...children],
      directory: session().directory,
      project: fixture.project,
      provider: fixture.provider,
      pageMessages: () => ({ items: [] }),
    })
    await page.route(
      (url) => url.pathname === `/session/${sessionID}/children`,
      (route) => route.fulfill({ json: children }),
    )
    await page.route(
      (url) => url.pathname === "/experimental/coordinator/state",
      (route) => route.fulfill({ json: { ...run, executions: [run] } }),
    )
    await page.route(
      (url) => url.pathname === "/experimental/dynamic-workflow/state",
      (route) => route.fulfill({ json: { runs: [], named: [] } }),
    )
    await page.route(
      (url) => url.pathname === "/session/usage",
      (route) => route.fulfill({ json: {} }),
    )
    await page.addInitScript(() => {
      localStorage.setItem("settings.v3", JSON.stringify({ general: { newLayoutDesigns: true } }))
      localStorage.setItem("stodex.global.dat:language", JSON.stringify({ locale: "en" }))
    })
    const href = `/server/${base64Encode(fixture.serverKey)}/session/${sessionID}`
    await page.goto(href)
    const editor = page.locator('[data-component="prompt-input"]')
    await expect(editor).toBeVisible()
    await editor.fill("/workflow")
    await editor.press("Enter")
    const panel = page.locator('[data-component="web-workflows"]')
    await expect(panel).toBeVisible()
    if (stopped) await panel.getByRole("button", { name: "History (h)", exact: true }).click()
    await panel.locator('[data-run-id="static-phase-outcome"]').click()
    const phase = panel.locator(".web-workflow-phases nav button").filter({ hasText: "Audit" })
    await expect(phase).toContainText("Failed")
    await expect(phase).not.toContainText("Completed")
    await phase.click()
    const agents = panel.locator("[data-agent-id]")
    await expect(agents).toHaveCount(3)
    for (const agent of await agents.all()) await expect(agent).toContainText("Completed")
    if (!stopped) await expect(panel).toContainText("Protected file changed; retry budget exhausted")
    await expect(page).toHaveURL(href)
  })
}
