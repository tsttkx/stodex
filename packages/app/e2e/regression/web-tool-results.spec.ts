import { expect, test } from "@playwright/test"
import { base64Encode } from "@stodex-ai/core/util/encode"
import { fixture } from "../smoke/session-timeline.fixture"
import { mockStodexServer } from "../utils/mock-server"
import {
  assistantMessage,
  session,
  sessionID,
  textPart,
  toolPart,
  userMessage,
} from "../performance/timeline-stability/fixture"

test("Web MCP and skill expansion shows persisted results and keeps copy actions", async ({ page, context }) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"])
  const mcp = JSON.stringify({ status: "OK", result: [{ handle: "tourist", rating: 3384 }] }, null, 2)
  const skill = "# Brainstorming\n\nRead the project context before discussing the design."
  await mockStodexServer(page, {
    sessions: [session()],
    directory: session().directory,
    project: fixture.project,
    provider: fixture.provider,
    pageMessages: () => ({
      items: [
        userMessage(),
        assistantMessage([
          toolPart("prt_mcp", "codeforces_get_user_info", "completed", { handles: "tourist" }, { output: mcp }),
          toolPart("prt_skill", "skill", "completed", { name: "brainstorming" }, { output: skill }),
          textPart("prt_answer", "Read both results."),
        ]),
      ],
    }),
    sessionStatus: { [sessionID]: { type: "idle" } },
  })
  await page.addInitScript(() =>
    localStorage.setItem(
      "settings.v3",
      JSON.stringify({ general: { newLayoutDesigns: true, showReasoningSummaries: true } }),
    ),
  )
  await page.goto(`/server/${base64Encode(fixture.serverKey)}/session/${sessionID}`)
  await page.locator(".assistant-process-header").click()
  for (const [id, output, expected] of [
    ["prt_mcp", mcp, "3384"],
    ["prt_skill", skill, "Read the project context"],
  ] as const) {
    const tool = page.locator(`[data-tool-part-id="${id}"]`)
    await tool.locator(".web-tool-row").click()
    await expect(tool.locator('[data-component="tool-output"]')).toContainText(expected)
    await tool.getByRole("button", { name: "Copy result", exact: true }).click()
    // Windows clipboard text uses CRLF even when writeText receives LF.
    await expect
      .poll(async () => (await page.evaluate(() => navigator.clipboard.readText())).replace(/\r\n/g, "\n"))
      .toBe(output)
    await tool.locator(".web-tool-row").click()
    await expect(tool.locator('[data-component="tool-output"]')).toHaveCount(0)
    await tool.locator(".web-tool-row").click()
    await expect(tool.locator('[data-component="tool-output"]')).toContainText(expected)
  }
})
