import { expect, test } from "@playwright/test"
import { base64Encode } from "@stodex-ai/core/util/encode"
import { fixture } from "../smoke/session-timeline.fixture"
import { mockStodexServer } from "../utils/mock-server"
import { installSseTransport } from "../utils/sse-transport"

for (const action of ["Enter", "Send"] as const) {
  test(`/status via ${action} reads the target session and exposes partial failure without mutation`, async ({
    page,
  }) => {
    await installSseTransport(page, { server: fixture.serverKey })
    await mockStodexServer(page, {
      directory: fixture.directory,
      project: fixture.project,
      provider: fixture.provider,
      sessions: fixture.sessions,
      pageMessages: () => ({ items: [] }),
    })
    await page.route(
      (url) => url.pathname === "/global/health",
      (route) => route.fulfill({ json: { healthy: true, version: "status-target-version" } }),
    )
    await page.route(
      (url) => url.pathname === `/api/session/${fixture.sessions[0]!.id}`,
      (route) =>
        route.fulfill({
          json: {
            data: {
              id: fixture.sessions[0]!.id,
              title: "Status target session",
              location: { directory: fixture.directory },
              model: { providerID: "status-provider", id: "status-model" },
            },
          },
        }),
    )
    await page.route(
      (url) => url.pathname === "/mcp",
      (route) => route.fulfill({ json: { "status-disabled-server": { status: "disabled" } } }),
    )
    await page.route(
      (url) => url.pathname === "/config/doctor",
      (route) => route.fulfill({ status: 503, json: { message: "Diagnostics temporarily unavailable" } }),
    )
    await page.addInitScript(() =>
      localStorage.setItem("settings.v3", JSON.stringify({ general: { newLayoutDesigns: true } })),
    )
    let usageReads = 0
    await page.route("**/web/activity/usage", (route) => {
      usageReads++
      return route.fulfill({ json: [] })
    })
    const id = fixture.sessions[0]!.id
    await Promise.all([
      page.waitForResponse((response) => new URL(response.url()).pathname === `/api/session/${id}/runtime/open`),
      page.goto(`/server/${base64Encode(fixture.serverKey)}/session/${id}`),
    ])
    const input = page.locator('[data-component="prompt-input"]')
    await expect(input).toBeVisible()
    const writes: string[] = []
    const directories: string[] = []
    page.on("request", (request) => {
      if (["POST", "PUT", "PATCH", "DELETE"].includes(request.method())) writes.push(request.url())
      if (new URL(request.url()).pathname === "/config/doctor")
        directories.push(
          request.headers()["x-stodex-directory"]
            ? decodeURIComponent(request.headers()["x-stodex-directory"]!)
            : (new URL(request.url()).searchParams.get("directory") ?? ""),
        )
    })
    await input.fill("/status")
    if (action === "Enter") await input.press("Enter")
    if (action === "Send") await page.locator('[data-action="prompt-submit"]').click()
    const status = page.locator('[data-component="web-status"]')
    await expect(status).toBeVisible()
    await expect(page.locator(".activity-calendar, .activity-kpis")).toHaveCount(0)
    await expect(status).toContainText("status-target-version")
    await expect(status).toContainText("Status target session")
    await expect(status).toContainText("status-provider/status-model")
    await expect(status).toContainText(fixture.directory)
    await expect(status).toContainText("status-disabled-server")
    await expect(status).toContainText("disabled")
    await expect(status.getByRole("alert")).toBeVisible()
    expect(usageReads).toBe(0)
    expect(directories).toEqual([fixture.directory])
    expect(writes).toEqual([])
    await page.keyboard.press("Escape")
    await expect(status).toHaveCount(0)
  })

  test(`/cost via ${action} stays a local command while no model is available`, async ({ page }) => {
    await installSseTransport(page, { server: fixture.serverKey })
    await mockStodexServer(page, {
      directory: fixture.directory,
      project: fixture.project,
      provider: { all: [], connected: [], default: {} },
      sessions: fixture.sessions,
      pageMessages: () => ({ items: [] }),
    })
    await page.route(
      (url) => url.pathname === "/agent",
      (route) => route.fulfill({ json: [] }),
    )
    const calls: { command: string; arguments: string; runtime: string; model?: unknown; agent?: unknown }[] = []
    const prompts: string[] = []
    await page.route(
      (url) => url.pathname === `/session/${fixture.sessions[0]!.id}/command`,
      (route) => {
        calls.push(route.request().postDataJSON())
        return route.fulfill({ json: { parts: [] } })
      },
    )
    page.on("request", (request) => {
      if (request.method() === "POST" && /\/(prompt|prompt_async|resume)$/.test(new URL(request.url()).pathname))
        prompts.push(request.url())
    })
    await page.addInitScript(() =>
      localStorage.setItem("settings.v3", JSON.stringify({ general: { newLayoutDesigns: true } })),
    )
    await page.goto(`/server/${base64Encode(fixture.serverKey)}/session/${fixture.sessions[0]!.id}`)
    const input = page.locator('[data-component="prompt-input"]')
    await expect(input).toBeVisible()
    await input.fill("/cost")
    if (action === "Enter") await input.press("Enter")
    if (action === "Send") await page.locator('[data-action="prompt-submit"]').click()
    await expect.poll(() => calls.length).toBe(1)
    expect(calls[0]).toMatchObject({ command: "cost", arguments: "", runtime: "v2" })
    expect(calls[0]?.model).toBeUndefined()
    expect(calls[0]?.agent).toBeUndefined()
    expect(prompts).toEqual([])
    await expect(input).toBeEmpty()
  })
}
