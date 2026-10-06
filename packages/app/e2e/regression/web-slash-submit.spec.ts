import { expect, test } from "@playwright/test"
import { base64Encode } from "@stodex-ai/core/util/encode"
import { fixture } from "../smoke/session-timeline.fixture"
import { mockStodexServer } from "../utils/mock-server"
import { session, sessionID } from "../performance/timeline-stability/fixture"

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
