import { expect, test } from "@playwright/test"
import { base64Encode } from "@stodex-ai/core/util/encode"
import { fixture } from "../smoke/session-timeline.fixture"
import { mockStodexServer } from "../utils/mock-server"

for (const kind of ["native", "legacy"] as const) {
  for (const delayed of [false, true]) {
    test(`cold ${kind} child permission restores the host dock, delayed ancestry=${delayed}`, async ({ page }) => {
      const childID = "ses_cold_workflow_child"
      const intermediateID = "ses_cold_workflow_parent"
      const foreignID = "ses_cold_foreign_child"
      const source = fixture.sessions.find((session) => session.id === fixture.sourceID)!
      const permission = (id: string, sessionID: string, command: string) =>
        kind === "native"
          ? { id, sessionID, action: "bash", resources: [command], save: [command], metadata: {} }
          : { id, sessionID, permission: "bash", patterns: [command], always: [command], metadata: {} }
      const state = { pending: true, childReads: 0, parentReads: 0, replies: [] as unknown[] }
      const gate = Promise.withResolvers<void>()
      await mockStodexServer(page, {
        directory: fixture.directory,
        project: fixture.project,
        provider: fixture.provider,
        // Cold bootstrap never lists the children and sends no live events.
        sessions: fixture.sessions,
        pageMessages: () => ({ items: [] }),
        sessionStatus: {},
      })
      await page.route(
        (url) => url.pathname === (kind === "native" ? "/api/permission/request" : "/permission"),
        (route) => {
          const items = [
            ...(state.pending ? [permission("per_cold_owned", childID, "git status --short")] : []),
            permission("per_cold_foreign", foreignID, "FOREIGN COMMAND"),
          ]
          return route.fulfill({ json: kind === "native" ? { data: items } : items })
        },
      )
      await page.route(
        (url) => url.pathname === `/session/${childID}`,
        (route) => {
          state.childReads += 1
          return route.fulfill({
            json: { ...source, id: childID, parentID: delayed ? intermediateID : fixture.sourceID },
          })
        },
      )
      await page.route(
        (url) => url.pathname === `/session/${intermediateID}`,
        async (route) => {
          state.parentReads += 1
          await gate.promise
          await route.fulfill({ json: { ...source, id: intermediateID, parentID: fixture.sourceID } })
        },
      )
      await page.route(
        (url) => url.pathname === `/session/${foreignID}`,
        (route) => route.fulfill({ json: { ...source, id: foreignID, parentID: fixture.targetID } }),
      )
      const replyPath =
        kind === "native"
          ? `/api/session/${childID}/permission/per_cold_owned/reply`
          : `/session/${childID}/permissions/per_cold_owned`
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
      const dock = page.locator('[data-component="dock-prompt"][data-kind="permission"]')
      try {
        await page.goto(`/server/${base64Encode(fixture.serverKey)}/session/${fixture.sourceID}`)
        await expect.poll(() => state.childReads).toBeGreaterThan(0)
        if (delayed) {
          await expect.poll(() => state.parentReads).toBeGreaterThan(0)
          await expect(dock).toHaveCount(0)
          gate.resolve()
        }
        await expect(dock).toBeVisible()
        await expect(dock).toContainText("git status --short")
        await expect(dock).not.toContainText("FOREIGN COMMAND")
        // Full page reload must rediscover the same existing request without SSE.
        await page.reload()
        await expect(dock).toContainText("git status --short")
        await dock.getByRole("button", { name: "Allow once", exact: true }).click()
        await expect.poll(() => state.replies).toEqual([kind === "native" ? { reply: "once" } : { response: "once" }])
        await expect(dock).toHaveCount(0)
        expect(state.pending).toBe(false)
      } finally {
        gate.resolve()
      }
    })
  }
}
