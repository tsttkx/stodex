import { expect, test } from "@playwright/test"
import { base64Encode } from "@stodex-ai/core/util/encode"
import { fixture } from "../smoke/session-timeline.fixture"
import { mockStodexServer } from "../utils/mock-server"

const description = "Review the project with two read-only agents and summarize their findings."
const scope = "Authorization is limited to this Workflow’s initiating session."
const hash = "a".repeat(64)

for (const scenario of [
  { action: "workflow.start", reply: "once", button: "Allow once", scoped: true },
  { action: "workflow.start", reply: "always", button: "Allow always", scoped: true },
  { action: "workflow.start", reply: "reject", button: "Deny", scoped: true },
  { action: "workflow.start", reply: "once", button: "Allow once", scoped: false },
  { action: "bash", reply: "once", button: "Allow once", scoped: false },
  { action: "read", reply: "once", button: "Allow once", scoped: false },
] as const) {
  test(`native ${scenario.action} permission shows human context and preserves ${scenario.reply} reply, scoped=${scenario.scoped}`, async ({
    page,
  }) => {
    const resources =
      scenario.action === "workflow.start"
        ? [`dynamic:${hash}`]
        : scenario.action === "bash"
          ? ["bun test"]
          : ["src/index.ts"]
    const permission = {
      id: "per_workflow_launch",
      sessionID: fixture.sourceID,
      action: scenario.action,
      resources,
      save: resources,
      metadata:
        scenario.action === "workflow.start"
          ? {
              description,
              dynamicWorkflow: true,
              workflowKind: "dynamic",
              workflowID: "workflow_internal_id",
              sourceHash: hash,
              capabilityHash: "b".repeat(64),
              ...(scenario.scoped
                ? { approvalScope: "dynamic-workflow-session", approvalSessionID: fixture.sourceID }
                : {}),
            }
          : {},
    }
    const state = { pending: true, replies: [] as unknown[] }
    await mockStodexServer(page, {
      directory: fixture.directory,
      project: fixture.project,
      provider: fixture.provider,
      sessions: fixture.sessions,
      pageMessages: () => ({ items: [] }),
    })
    await page.route(/\/api\/permission\/request(?:\?.*)?$/, (route) =>
      route.fulfill({ json: { data: state.pending ? [permission] : [] } }),
    )
    const replyPath = `/api/session/${fixture.sourceID}/permission/${permission.id}/reply`
    await page.route(
      (url) => url.pathname === replyPath,
      async (route) => {
        expect(route.request().method()).toBe("POST")
        state.replies.push(route.request().postDataJSON())
        state.pending = false
        await route.fulfill({ status: 204 })
      },
    )
    await page.addInitScript(
      ({ server }) => {
        localStorage.setItem("settings.v3", JSON.stringify({ general: { newLayoutDesigns: true } }))
        localStorage.setItem("stodex.global.dat:language", JSON.stringify({ locale: "en" }))
        localStorage.setItem("stodex.global.dat:server", JSON.stringify({ list: [server] }))
      },
      { server: fixture.serverKey },
    )
    await page.goto(`/server/${base64Encode(fixture.serverKey)}/session/${fixture.sourceID}`)
    const dock = page.locator('[data-component="dock-prompt"][data-kind="permission"]')
    await expect(dock).toBeVisible()
    if (scenario.action === "workflow.start") {
      await expect(dock.locator('[data-slot="permission-header-title"]')).toHaveText("Start Dynamic Workflow")
      await expect(dock).toContainText(description)
      await expect(dock.locator('[data-slot="permission-patterns"]')).toHaveCount(0)
      for (const internal of [hash, "dynamic:", "workflow_internal_id", fixture.sourceID, "b".repeat(64)])
        await expect(dock).not.toContainText(internal)
      if (scenario.scoped) await expect(dock).toContainText(scope)
      if (!scenario.scoped) await expect(dock).not.toContainText(scope)
    }
    if (scenario.action !== "workflow.start") {
      await expect(dock.locator('[data-slot="permission-header-title"]')).toHaveText("Permission required")
      await expect(dock.locator('[data-slot="permission-patterns"] code')).toHaveText(resources)
      await expect(dock).not.toContainText(scope)
    }
    const reply = page.waitForResponse((response) => new URL(response.url()).pathname === replyPath)
    await dock.getByRole("button", { name: scenario.button, exact: true }).click()
    expect((await reply).status()).toBe(204)
    expect(state.replies).toEqual([{ reply: scenario.reply }])
    await expect(dock).toHaveCount(0)
  })
}
