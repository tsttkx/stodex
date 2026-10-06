import { expect, test } from "@playwright/test"
import { base64Encode } from "@stodex-ai/core/util/encode"
import { fixture } from "../smoke/session-timeline.fixture"
import { mockStodexServer } from "../utils/mock-server"
import { session, sessionID } from "../performance/timeline-stability/fixture"

for (const action of ["Send", "Enter"] as const) {
  for (const busy of [false, true]) {
    test(`/stop through ${action} uses the existing interrupt boundary when ${busy ? "busy" : "idle"}`, async ({ page }) => {
      await mockStodexServer(page, {
        sessions: [session()], directory: session().directory, project: fixture.project, provider: fixture.provider,
        pageMessages: () => ({ items: [] }), sessionStatus: { [sessionID]: { type: busy ? "busy" : "idle" } },
      })
      const writes: { path: string; body: unknown; inputIDs: string[]; directory: string }[] = []
      await page.route(/\/api\/session\/[^/]+\/interrupt(?:\?.*)?$/, async (route) => {
        const url = new URL(route.request().url())
        writes.push({ path: url.pathname, body: route.request().postDataJSON(), inputIDs: url.searchParams.getAll("inputIDs"), directory: decodeURIComponent(route.request().headers()["x-stodex-directory"] ?? "") })
        await route.fulfill({ json: { cancelled: [] } })
      })
      const unexpected: string[] = []
      page.on("request", (request) => {
        const path = new URL(request.url()).pathname
        if (request.method() === "POST" && (path === "/session" || /\/(prompt|prompt_async|command)$/.test(path))) unexpected.push(path)
      })
      await page.addInitScript(() => localStorage.setItem("settings.v3", JSON.stringify({ general: { newLayoutDesigns: true } })))
      await page.goto(`/server/${base64Encode(fixture.serverKey)}/session/${sessionID}`)
      const editor = page.locator('[data-component="prompt-input"]')
      await editor.fill("/stop")
      if (action === "Send") await page.locator('[data-action="prompt-submit"]').click()
      if (action === "Enter") await editor.press("Enter")
      await expect.poll(() => writes.length).toBe(1)
      expect(writes[0]).toEqual({ path: `/api/session/${sessionID}/interrupt`, body: null, inputIDs: [], directory: session().directory })
      await expect(editor).toBeEmpty()
      expect(unexpected).toEqual([])

      await editor.fill("/new")
      await editor.press("Enter")
      await expect(page).toHaveURL(/\/new-session\?draftId=/)
      await editor.fill("/stop")
      if (action === "Send") await page.locator('[data-action="prompt-submit"]').click()
      if (action === "Enter") await editor.press("Enter")
      await expect(editor).toBeEmpty()
      expect(writes).toHaveLength(1)
      expect(unexpected).toEqual([])
    })
  }
}

test("failed /stop stays visible as a real error and never starts a prompt", async ({ page }) => {
  const prompts: string[] = []
  page.on("request", (request) => {
    if (request.method() === "POST" && /\/(prompt|prompt_async|command)$/.test(new URL(request.url()).pathname)) prompts.push(request.url())
  })
  await mockStodexServer(page, {
    sessions: [session()], directory: session().directory, project: fixture.project, provider: fixture.provider,
    pageMessages: () => ({ items: [] }), sessionStatus: { [sessionID]: { type: "busy" } },
  })
  await page.route(/\/api\/session\/[^/]+\/interrupt(?:\?.*)?$/, (route) => route.fulfill({ status: 503, json: { message: "Stop request could not reach the active runtime" } }))
  await page.goto(`/server/${base64Encode(fixture.serverKey)}/session/${sessionID}`)
  const editor = page.locator('[data-component="prompt-input"]')
  await editor.fill("/stop")
  await page.locator('[data-action="prompt-submit"]').click()
  await expect(page.getByText("Stop request could not reach the active runtime", { exact: true })).toBeVisible()
  expect(prompts).toEqual([])
})
