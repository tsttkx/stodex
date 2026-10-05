import { test, expect } from "@playwright/test"
import { base64Encode } from "@opencode-ai/core/util/encode"
import { mockOpenCodeServer } from "../../utils/mock-server"
import { fixture } from "./session-timeline-stress.fixture"
import { installStressSessionTabs, stressSessionHref } from "./timeline-test-helpers"

for (const action of ["Delete", "Reset"] as const) {
  for (const state of ["clean", "committed", "untracked", "error", "empty", "invalid"] as const) {
    test(`workspace ${action.toLowerCase()} detects ${state} status`, async ({ page }) => {
      const sandbox = `${fixture.directory}-status-worktree`
      const server = `http://127.0.0.1:${process.env.PLAYWRIGHT_SERVER_PORT ?? "4096"}`
      await page.addInitScript(
        ({ server }) => {
          localStorage.setItem("opencode.global.dat:language", JSON.stringify({ locale: "en" }))
          localStorage.setItem("settings.v3", JSON.stringify({ general: { newLayoutDesigns: false } }))
          for (const key of ["opencode.global.dat:layout", `opencode.global.dat:${server}\u0000layout`]) {
            localStorage.setItem(key, JSON.stringify({ sidebar: { opened: true, workspacesDefault: true } }))
          }
        },
        { server },
      )
      await mockOpenCodeServer(page, {
        sessions: fixture.sessions,
        provider: fixture.provider,
        directory: fixture.directory,
        project: { ...fixture.project, sandboxes: [sandbox] },
        pageMessages: () => ({ items: fixture.messages[fixture.sourceID].slice(0, 2) }),
      })
      const checked: string[] = []
      const mutations: string[] = []
      await page.route("**/experimental/worktree/status**", async (route) => {
        expect(route.request().method()).toBe("GET")
        checked.push(new URL(route.request().url()).searchParams.get("directory") ?? "")
        await route.fulfill({
          status: state === "error" ? 400 : 200,
          contentType: "application/json",
          body:
            state === "error"
              ? JSON.stringify({ name: "WorktreeStatusFailedError", data: { message: "Default branch not found" } })
              : state === "empty"
                ? "null"
                : JSON.stringify({
                    changedFiles: state === "untracked" ? 1 : 0,
                    commits: state === "invalid" ? -1 : state === "committed" ? 1 : 0,
                  }),
        })
      })
      await page.route(/\/experimental\/worktree(?:\/reset)?(?:\?|$)/, async (route) => {
        if (route.request().method() === "GET") return route.fallback()
        mutations.push(route.request().method())
        await route.fulfill({ contentType: "application/json", body: "true" })
      })
      await installStressSessionTabs(page, { sessionIDs: [fixture.sourceID] })
      await page.goto(stressSessionHref(fixture.sourceID))
      const workspace = page.locator(
        `[data-component="workspace-item"][data-workspace="${base64Encode(sandbox)}"]:visible`,
      )
      await workspace.hover()
      await workspace.locator('[data-action="workspace-menu"]').click()
      await page.getByRole("menuitem", { name: action, exact: true }).click()
      const dialog = page.getByRole("dialog")
      await expect(dialog).toContainText(
        state === "error" || state === "empty" || state === "invalid"
          ? "Unable to verify git status."
          : state === "clean"
            ? "No unmerged changes detected."
            : "Unmerged changes detected in this workspace.",
      )
      expect(checked).toEqual([sandbox])
      await dialog.getByRole("button", { name: "Cancel", exact: true }).click()
      await expect(dialog).toHaveCount(0)
      expect(mutations).toEqual([])
    })
  }
}
