import { expect, test } from "@playwright/test"
import { base64Encode } from "@stodex-ai/core/util/encode"
import { fixture } from "../smoke/session-timeline.fixture"
import { mockStodexServer } from "../utils/mock-server"
import { session, sessionID } from "../performance/timeline-stability/fixture"

test.beforeEach(async ({ page }) => {
  await page.addInitScript((server) => {
    localStorage.setItem("stodex.global.dat:server", JSON.stringify({ list: [server] }))
    localStorage.setItem("stodex.settings.dat:defaultServerUrl", server)
  }, fixture.serverKey)
})

for (const action of ["Send", "Enter"] as const) {
  test(`Web /mcp opens the registered command through ${action} without model admission`, async ({ page }) => {
    await mockStodexServer(page, {
      sessions: [session()],
      directory: session().directory,
      project: fixture.project,
      provider: fixture.provider,
      pageMessages: () => ({ items: [] }),
      sessionStatus: { [sessionID]: { type: "idle" } },
    })
    await page.route((url) => url.pathname === "/mcp/project", (route) =>
      route.fulfill({ json: { pending: [], errors: [] } }),
    )
    const prompts: string[] = []
    page.on("request", (request) => {
      if (request.method() === "POST" && /\/(prompt|prompt_async|command)$/.test(new URL(request.url()).pathname))
        prompts.push(request.url())
    })
    await page.addInitScript(() =>
      localStorage.setItem("settings.v3", JSON.stringify({ general: { newLayoutDesigns: true } })),
    )
    await page.goto(`/server/${base64Encode(fixture.serverKey)}/session/${sessionID}`)
    const editor = page.locator('[data-component="prompt-input"]')
    await editor.fill("/mcp")
    await expect(editor).toHaveText("/mcp")
    await expect(page.locator('[data-slash-id="mcp.toggle"]')).toBeVisible()
    if (action === "Send") await page.locator('[data-action="prompt-submit"]').click()
    if (action === "Enter") await editor.press("Enter")
    await expect(page.getByRole("dialog")).toContainText("MCPs")
    expect(prompts).toEqual([])
    await page.keyboard.press("Escape")
    await expect(editor).toHaveText("")
  })
}

for (const command of ["fork", "branch"] as const) {
  test(`Web /${command} with its slash menu open executes exactly once on Enter`, async ({ page }) => {
    const source = session()
    const child = session({ id: "ses_slash_branch_target", title: "Untitled branch" })
    const sessions = [source]
    const writes: { method: string; path: string; origin: string; directory: string; body: unknown }[] = []
    await mockStodexServer(page, {
      sessions,
      directory: source.directory,
      project: fixture.project,
      provider: fixture.provider,
      pageMessages: () => ({ items: [] }),
      sessionStatus: { [sessionID]: { type: "idle" } },
    })
    await page.route(/\/api\/agent-view(?:\?.*)?$/, (route) => route.fulfill({ json: { data: [] } }))
    await page.route(/\/(?:api\/agent-view|session)\/[^/]+\/fork(?:\?.*)?$/, async (route) => {
      const url = new URL(route.request().url())
      if (url.pathname.startsWith("/api/agent-view/")) {
        return route.fulfill({
          json: {
            data: {
              sessionID: route.request().postDataJSON().id,
              title: "Independent background copy",
              directory: source.directory,
              sourceDirectory: source.directory,
              status: "idle",
              pinned: false,
              connected: true,
              createdAt: source.time.created,
              updatedAt: source.time.updated,
            },
          },
        })
      }
      sessions.push(child)
      return route.fulfill({ json: child })
    })
    await page.route(new RegExp(`/session/${child.id}(?:\\?.*)?$`), async (route) => {
      if (route.request().method() !== "PATCH") return route.fallback()
      Object.assign(child, route.request().postDataJSON())
      await route.fulfill({ json: child })
    })
    page.on("request", (request) => {
      if (!["POST", "PUT", "PATCH", "DELETE"].includes(request.method())) return
      const url = new URL(request.url())
      if (/\/runtime\/(open|close)$/.test(url.pathname)) return
      if (/^\/web\/session\/[^/]+\/connect$/.test(url.pathname)) return
      writes.push({
        method: request.method(),
        path: url.pathname,
        origin: url.origin,
        directory: decodeURIComponent(request.headers()["x-stodex-directory"] ?? ""),
        body: request.postData() ? request.postDataJSON() : null,
      })
    })
    await page.addInitScript(() =>
      localStorage.setItem("settings.v3", JSON.stringify({ general: { newLayoutDesigns: true } })),
    )
    const original = `/server/${base64Encode(fixture.serverKey)}/session/${sessionID}`
    await page.goto(original)
    const editor = page.locator('[data-component="prompt-input"]')
    await editor.fill(`/${command}`)
    await expect(editor).toHaveText(`/${command}`)
    await expect(page.locator(`[data-slash-id="web.${command}"]`)).toBeVisible()
    const endpoint = command === "fork" ? `/api/agent-view/${sessionID}/fork` : `/session/${sessionID}/fork`
    const response = page.waitForResponse(
      (response) => response.request().method() === "POST" && new URL(response.url()).pathname === endpoint,
    )
    await editor.press("Enter")
    expect((await response).ok()).toBe(true)
    if (command === "fork") {
      await expect(page.getByText("Created independent background copy", { exact: true })).toBeVisible()
      await expect(page).toHaveURL(original)
      expect(writes).toEqual([
        {
          method: "POST",
          path: endpoint,
          origin: fixture.serverKey,
          directory: source.directory,
          body: { id: expect.stringMatching(/^ses_/) },
        },
      ])
    }
    if (command === "branch") {
      await expect(page).toHaveURL(`/server/${base64Encode(fixture.serverKey)}/session/${child.id}`)
      expect(writes.map((request) => [request.method, request.path])).toEqual([
        ["POST", endpoint],
        ["PATCH", `/session/${child.id}`],
      ])
      expect(writes[1]?.body).toEqual({ title: `${source.title} (Branch)` })
      expect(
        writes.every((request) => request.origin === fixture.serverKey && request.directory === source.directory),
      ).toBe(true)
    }
    await expect(editor).toHaveText("")
    await expect(page.locator(`[data-slash-id="web.${command}"]`)).toHaveCount(0)
    expect(writes.filter((request) => request.method === "POST" && request.path === endpoint)).toHaveLength(1)
    expect(writes.some((request) => /\/(prompt|prompt_async|command)$/.test(request.path))).toBe(false)
  })
}
