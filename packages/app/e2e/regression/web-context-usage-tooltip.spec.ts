import { expect, test } from "@playwright/test"
import type { SessionMessage } from "@stodex-ai/sdk/v2/client"
import { base64Encode } from "@stodex-ai/core/util/encode"
import { fixture } from "../smoke/session-timeline.fixture"
import { session, sessionID } from "../performance/timeline-stability/fixture"
import { mockStodexServer } from "../utils/mock-server"

for (const scenario of ["known", "missing model", "unknown usage"] as const) {
  test(`context popover shows the server report instead of cumulative session tokens (${scenario})`, async ({
    page,
  }, testInfo) => {
    const current = session({
      cost: 1.25,
      tokens: { input: 400_000, output: 30_000, reasoning: 5_000, cache: { read: 12_000, write: 677 } },
    })
    const messages: SessionMessage[] = [
      { id: "msg_1000_context_user", type: "user", text: "Inspect context accounting", time: { created: 1 } },
      {
        id: "msg_1001_context_assistant",
        type: "assistant",
        agent: "general",
        model: { providerID: "stodex", id: scenario === "missing model" ? "unlisted-model" : "claude-opus-4-6" },
        time: { created: 2, completed: 3 },
        content: [{ id: "txt-0", type: "text", text: "Context accounting response complete." }],
        tokens: { input: 30_000, output: 2_000, reasoning: 1_000, cache: { read: 2_500, write: 832 } },
        usageKnown: scenario !== "unknown usage",
        finish: "stop",
      },
    ]
    await mockStodexServer(page, {
      sessions: [current],
      directory: current.directory,
      project: fixture.project,
      provider: {
        ...fixture.provider,
        all: fixture.provider.all.map((provider) => ({
          ...provider,
          models: Object.fromEntries(
            Object.entries(provider.models).map(([id, model]) => [id, { ...model, limit: { context: 272_000 } }]),
          ),
        })),
      },
      pageMessages: () => ({ items: [] }),
      sessionStatus: {},
    })
    await page.route(
      (url) => url.pathname === `/api/session/${sessionID}/message`,
      (route) => route.fulfill({ json: { data: [...messages].reverse(), cursor: {} } }),
    )
    await page.route(/\/web\/session\/context(?:\?.*)?$/, (route) =>
      route.fulfill({
        json: {
          categories: [{ name: "Messages", tokens: 33_332, color: "purple_FOR_SUBAGENTS_ONLY" }],
          totalTokens: 33_332,
          rawMaxTokens: scenario === "missing model" ? 0 : 272_000,
          maxTokens: 272_000,
          percentage: 12.3,
          gridRows: [],
          model: "Context fixture",
          memoryFiles: [],
          mcpTools: [],
          agents: [],
          isAutoCompactEnabled: true,
          apiUsage:
            scenario === "unknown usage"
              ? null
              : {
                  input_tokens: 33_332,
                  output_tokens: 2000,
                  cache_creation_input_tokens: 0,
                  cache_read_input_tokens: 0,
                },
        },
      }),
    )
    const mutations: string[] = []
    page.on("request", (request) => {
      if (!["POST", "PUT", "PATCH", "DELETE"].includes(request.method())) return
      const pathname = new URL(request.url()).pathname
      if (pathname === `/api/session/${sessionID}/runtime/open` || pathname === `/web/session/${sessionID}/connect`)
        return
      mutations.push(`${request.method()} ${pathname}`)
    })
    await page.addInitScript(() =>
      localStorage.setItem("settings.v3", JSON.stringify({ general: { newLayoutDesigns: true } })),
    )
    await page.goto(`/server/${base64Encode(fixture.serverKey)}/session/${sessionID}`)
    await expect(page.locator('[data-component="session-timeline"]')).toContainText(
      "Context accounting response complete.",
    )
    for (const reload of [false, true]) {
      if (reload) {
        await page.reload()
        await expect(page.locator('[data-component="session-timeline"]')).toContainText(
          "Context accounting response complete.",
        )
      }
      const indicator = page.getByRole("button", { name: "View context usage", exact: true })
      await expect(indicator).toBeVisible()
      await indicator.click()
      const popup = page.locator(".web-context-popover")
      await expect(popup).toBeVisible()
      await expect(popup).toContainText(scenario === "missing model" ? "—" : "12.3%")
      await expect(popup.locator(".web-context-total")).toContainText(
        `33.3k / ${scenario === "missing model" ? "—" : "272k"}`,
      )
      await expect(popup).not.toContainText("447.7k")
      await expect(popup.getByRole("slider")).toHaveCount(0)
      await testInfo.attach(`context-popover-${scenario}`, { body: await popup.screenshot(), contentType: "image/png" })
      await page.keyboard.press("Escape")
      await expect(popup).toBeHidden()
      await expect(indicator).toBeFocused()
    }
    expect(mutations).toEqual([])
  })
}
