import { expect, test } from "@playwright/test"
import { base64Encode } from "@opencode-ai/core/util/encode"
import { mockOpenCodeServer } from "../utils/mock-server"
import { expectSessionTitle } from "../utils/waits"

for (const item of [
  ...["plain", "vendor/model", "vendor/family/model", "constructor", "__proto__", "toString"].map((modelID) => ({
    modelID,
    exists: true,
  })),
  ...["missing", "constructor", "__proto__", "toString"].map((modelID) => ({ modelID, exists: false })),
]) {
  test(`configured model selection preserves ${item.modelID}${item.exists ? "" : " fallback"}`, async ({ page }) => {
    const directory = "C:/OpenCode/ModelSelection"
    const sessionID = "ses_model_selection"
    const title = "Configured model selection"
    const time = { created: 1700000000000, updated: 1700000000000 }
    await mockOpenCodeServer(page, {
      directory,
      project: { id: "proj_model_selection", worktree: directory, time },
      sessions: [{ id: sessionID, slug: "model-selection", projectID: "proj_model_selection", directory, title, time }],
      pageMessages: () => ({ items: [] }),
      provider: {
        all: [
          {
            id: "openrouter",
            name: "OpenRouter",
            models: Object.fromEntries(
              [
                ...new Set([
                  "fallback",
                  "plain",
                  "vendor/model",
                  "vendor/family/model",
                  ...(item.exists ? [item.modelID] : []),
                ]),
              ].map((id) => [
                id,
                {
                  id,
                  name: `Model ${id}`,
                  limit: { context: 200000 },
                },
              ]),
            ),
          },
        ],
        connected: ["openrouter"],
        default: { openrouter: "fallback" },
      },
    })
    await page.route(
      (url) => url.pathname === "/config",
      (route) =>
        route.fulfill({
          contentType: "application/json",
          body: JSON.stringify({ model: `openrouter/${item.modelID}` }),
        }),
    )
    await page.goto(`/${base64Encode(directory)}/session/${sessionID}`)
    await expectSessionTitle(page, title)
    await expect(page.locator('[data-action="prompt-model"]').first()).toHaveText(
      `Model ${item.exists ? item.modelID : "fallback"}`,
    )
  })
}
