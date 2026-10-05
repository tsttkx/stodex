import { expect, test } from "@playwright/test"
import { mockOpenCodeServer } from "../utils/mock-server"
import { fixture } from "../performance/timeline/session-timeline-stress.fixture"
import { installStressSessionTabs, stressSessionHref } from "../performance/timeline/timeline-test-helpers"

for (const newLayoutDesigns of [false, true]) {
  test(`refreshes default-branch modes in ${newLayoutDesigns ? "V2" : "legacy"}`, async ({ page }) => {
    const errors: string[] = []
    page.on("pageerror", (error) => errors.push(error.message))
    const state = { branch: "main", default_branch: "main" }
    const response = { fail: false, gate: undefined as ReturnType<typeof Promise.withResolvers<void>> | undefined }
    const calls = { info: 0, diff: 0, delivered: 0, config: 0 }
    const events: Array<{ directory: string; payload: Record<string, unknown> }> = []
    await page.route("**/*", (route) => {
      const url = new URL(route.request().url())
      return url.hostname === "127.0.0.1" || url.protocol === "data:" ? route.continue() : route.abort()
    })
    await mockOpenCodeServer(page, {
      sessions: fixture.sessions,
      provider: fixture.provider,
      directory: fixture.directory,
      project: fixture.project,
      pageMessages: () => ({ items: fixture.messages.ses_smoke_source.slice(0, 2) }),
      events: () => {
        const next = events.splice(0)
        calls.delivered += next.length
        return next
      },
      eventRetry: 16,
    })
    await page.route(/\/vcs(?:\?.*)?$/, async (route) => {
      calls.info++
      const snapshot = { ...state }
      const gate = response.gate
      response.gate = undefined
      if (gate) await gate.promise
      if (response.fail) {
        response.fail = false
        return route.fulfill({ status: 503, contentType: "application/json", body: '{"error":"offline"}' })
      }
      return route.fulfill({ contentType: "application/json", body: JSON.stringify(snapshot) })
    })
    await page.route("**/vcs/diff**", (route) => {
      calls.diff++
      return route.fulfill({ contentType: "application/json", body: "[]" })
    })
    await page.route(/\/config(?:\?.*)?$/, (route) => {
      calls.config++
      return route.fallback()
    })
    await page.addInitScript(
      ({ newLayoutDesigns, server }) => {
        localStorage.setItem("opencode.global.dat:language", JSON.stringify({ locale: "en" }))
        localStorage.setItem("settings.v3", JSON.stringify({ general: { newLayoutDesigns } }))
        for (const key of ["opencode.global.dat:layout", `opencode.global.dat:${server}\u0000layout`]) {
          localStorage.setItem(key, JSON.stringify({ review: { diffStyle: "split", panelOpened: true } }))
        }
      },
      { newLayoutDesigns, server: `http://127.0.0.1:${process.env.PLAYWRIGHT_SERVER_PORT ?? "4096"}` },
    )
    await installStressSessionTabs(page, { sessionIDs: [fixture.sourceID] })
    await page.goto(stressSessionHref(fixture.sourceID))
    await expect(page.locator("#review-panel")).toBeVisible({ timeout: 20_000 })
    const mode = page.getByRole("button", { name: "Git changes", exact: true })
    await expect(mode).toBeVisible()
    await mode.click()
    await expect(page.getByRole("option", { name: "Branch changes", exact: true })).toHaveCount(0)
    await page.keyboard.press("Escape")
    const before = { ...calls }
    const send = (file: string) =>
      events.push({
        directory: fixture.directory,
        payload: { type: "file.watcher.updated", properties: { file, event: "change" } },
      })

    state.default_branch = "trunk"
    for (let index = 0; index < 40; index++) send("C:/shared-repository.git/config")
    await expect.poll(() => calls.delivered).toBe(before.delivered + 40)
    await expect.poll(() => calls.info).toBe(before.info + 1)
    await mode.click()
    await expect(page.getByRole("option", { name: "Branch changes", exact: true })).toBeVisible()
    await page.keyboard.press("Escape")
    await expect
      .poll(() =>
        page.evaluate(() =>
          Object.entries(localStorage)
            .filter(([key]) => key.endsWith(":vcs"))
            .some(([, value]) => JSON.parse(value).value?.default_branch === "trunk"),
        ),
      )
      .toBe(true)

    const refreshed = { ...calls }
    for (let index = 0; index < 80; index++) send(`${fixture.directory}/src/ordinary-${index}.ts`)
    await expect.poll(() => calls.delivered).toBe(refreshed.delivered + 80)
    await expect.poll(() => calls.diff).toBeGreaterThan(refreshed.diff)
    await page.waitForTimeout(250)
    expect(calls.info).toBe(refreshed.info)
    expect(calls.config).toBe(before.config)

    state.default_branch = "main"
    send("C:/shared-repository.git/packed-refs")
    await expect.poll(() => calls.info).toBe(refreshed.info + 1)
    await mode.click()
    await expect(page.getByRole("option", { name: "Branch changes", exact: true })).toHaveCount(0)
    await page.keyboard.press("Escape")

    // A live event invalidates a snapshot already requested by bootstrap.
    const gate = Promise.withResolvers<void>()
    response.gate = gate
    const beforeReload = { ...calls }
    try {
      await page.reload()
      await expect.poll(() => calls.info).toBe(beforeReload.info + 1)
      state.default_branch = "trunk"
      send("C:\\shared-repository.git\\refs\\remotes\\origin\\HEAD")
      await expect.poll(() => calls.delivered).toBeGreaterThan(beforeReload.delivered)
    } finally {
      gate.resolve()
    }
    await expect.poll(() => calls.info).toBe(beforeReload.info + 2)
    await expect(mode).toBeVisible()
    await mode.click()
    await expect(page.getByRole("option", { name: "Branch changes", exact: true })).toBeVisible()
    await page.keyboard.press("Escape")

    const beforeFailure = { ...calls }
    state.default_branch = "main"
    response.fail = true
    send("C:/shared-repository.git/config.worktree")
    await expect.poll(() => calls.info).toBe(beforeFailure.info + 1)
    await page.waitForTimeout(200)
    await mode.click()
    await expect(page.getByRole("option", { name: "Branch changes", exact: true })).toBeVisible()
    await page.keyboard.press("Escape")
    send("C:/shared-repository.git/config.worktree")
    await expect.poll(() => calls.info).toBe(beforeFailure.info + 2)
    await mode.click()
    await expect(page.getByRole("option", { name: "Branch changes", exact: true })).toHaveCount(0)
    await page.keyboard.press("Escape")
    expect(calls.config).toBe(beforeFailure.config)
    expect(errors).toEqual([])
  })
}
