import { expect, test, type Page } from "@playwright/test"
import type { SessionMessage } from "@stodex-ai/sdk/v2"
import { base64Encode } from "@stodex-ai/core/util/encode"
import { fixture } from "../smoke/session-timeline.fixture"
import { session, sessionID } from "../performance/timeline-stability/fixture"
import { mockStodexServer } from "../utils/mock-server"

const narration = "First provider turn: inspect the contract before answering."
const final = "Final provider turn: verified answer B only."
const timeline = (page: Page) => page.locator('[data-component="session-timeline"]:visible')

for (const adjacent of [false, true]) {
  test(`native repeated text IDs keep narration visible and copy only the final answer after reload (notice/error=${adjacent})`, async ({
    page,
    context,
  }) => {
    await context.grantPermissions(["clipboard-read", "clipboard-write"])
    await open(page, "text", adjacent)
    const inspect = async () => {
      const process = timeline(page).locator(".assistant-process")
      await expect(process).toHaveCount(0)
      const answer = timeline(page).locator('[data-component="text-part"]').filter({ hasText: final })
      await expect(answer).toBeVisible()
      expect(await answer.evaluate((node) => node.closest(".assistant-process") === null)).toBe(true)
      await expect(timeline(page).locator('[data-component="text-part"]').filter({ hasText: narration })).toBeVisible()
      if (adjacent) {
        await expect(timeline(page).getByText("Memory updated", { exact: true })).toBeVisible()
        await expect(timeline(page).getByText("Provider unavailable", { exact: true })).toBeVisible()
      }
      await answer.hover()
      await timeline(page).getByRole("button", { name: "Copy response", exact: true }).click()
      await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(final)
      await expect(answer).toBeVisible()
    }
    await inspect()
    await page.reload()
    await inspect()
  })
}

for (const kind of ["reasoning", "bash", "read", "context"] as const) {
  test(`repeated ${kind} IDs in separate native messages keep expansion independent`, async ({ page }) => {
    await open(page, kind)
    for (const header of await timeline(page).locator(".assistant-process-header").all()) await header.click()
    const buttons =
      kind === "reasoning"
        ? timeline(page).locator(".assistant-process-step-label")
        : kind === "context"
          ? timeline(page).locator(".web-context-group [data-timeline-part-id] > .web-tool-row")
          : kind === "read"
            ? timeline(page).locator(".web-context-group [data-timeline-part-id] > .web-tool-row")
            : timeline(page).locator(".web-tool-row")
    await expect(buttons).toHaveCount(2)
    await expect(buttons.nth(0)).toHaveAttribute("aria-expanded", "false")
    await expect(buttons.nth(1)).toHaveAttribute("aria-expanded", "false")
    await buttons.nth(0).click()
    await expect(buttons.nth(0)).toHaveAttribute("aria-expanded", "true")
    await expect(buttons.nth(1)).toHaveAttribute("aria-expanded", "false")
    if (kind === "reasoning")
      await expect(timeline(page).locator('[data-component="reasoning-part"]')).toHaveText("Reasoning A")
    if (kind === "read")
      await expect(timeline(page).locator(".web-tool-output").getByText("Read output A", { exact: true })).toBeVisible()
    if (kind === "bash")
      await expect(timeline(page).locator('[data-slot="bash-pre"]:visible')).toHaveText("$ echo A\n\nShell output A")
    await buttons.nth(0).click()
    await buttons.nth(1).click()
    await expect(buttons.nth(0)).toHaveAttribute("aria-expanded", "false")
    await expect(buttons.nth(1)).toHaveAttribute("aria-expanded", "true")
    if (kind === "reasoning")
      await expect(timeline(page).locator('[data-component="reasoning-part"]')).toHaveText("Reasoning B")
    if (kind === "read")
      await expect(timeline(page).locator(".web-tool-output").getByText("Read output B", { exact: true })).toBeVisible()
    if (kind === "bash")
      await expect(timeline(page).locator('[data-slot="bash-pre"]:visible')).toHaveText("$ echo B\n\nShell output B")
  })
}

async function open(page: Page, kind: "text" | "reasoning" | "bash" | "read" | "context", adjacent = false) {
  const history: SessionMessage[] = [
    { id: "msg_1000_identity_user", type: "user", text: "Inspect then answer", time: { created: 1700000000000 } },
    ...["A", "B"].map(
      (label, index): SessionMessage => ({
        id: `msg_100${index + 1}_identity_assistant`,
        type: "assistant",
        agent: "general",
        model: { providerID: "stodex", id: "claude-opus-4-6" },
        time: { created: 1700000000100 + index * 200, completed: 1700000000200 + index * 200 },
        finish: "stop",
        ...(adjacent && index === 0 ? { error: { type: "unknown", message: "Provider unavailable" } } : {}),
        content: [
          ...(kind === "reasoning"
            ? [{ id: "reasoning-0", type: "reasoning" as const, text: `Reasoning ${label}` }]
            : []),
          ...(kind === "bash" || kind === "read" || kind === "context"
            ? [
                {
                  id: "tool-0",
                  type: "tool" as const,
                  name: kind === "bash" ? "bash" : "read",
                  provider: { executed: false },
                  time: { created: 1700000000110 + index * 200, completed: 1700000000120 + index * 200 },
                  state: {
                    status: "completed" as const,
                    input:
                      kind === "bash"
                        ? { command: `echo ${label}`, description: `Run shell ${label}` }
                        : { path: `src/${label}.ts` },
                    content: [{ type: "text" as const, text: `${kind === "bash" ? "Shell" : "Read"} output ${label}` }],
                    outputPaths: [],
                    structured: {},
                  },
                },
              ]
            : []),
          // Context groups are deliberately separated by a real narration part.
          ...(kind === "text" || kind === "context" || index === 1
            ? [
                {
                  id: kind === "text" ? "txt-0" : `txt-${index}`,
                  type: "text" as const,
                  text: index ? final : narration,
                },
              ]
            : []),
        ],
      }),
    ),
    ...(adjacent
      ? [
          {
            id: "msg_1003_identity_memory",
            type: "synthetic" as const,
            sessionID,
            text: "Saved 2 memories",
            time: { created: 1700000000800 },
            metadata: { modelVisible: false, memorySavedVerb: "Saved", memorySavedPaths: ["C:/Stodex/memory/a.md"] },
          },
        ]
      : []),
  ]
  await mockStodexServer(page, {
    directory: session().directory,
    project: fixture.project,
    provider: fixture.provider,
    sessions: [session()],
    pageMessages: () => ({ items: [] }),
  })
  await page.route(`**/api/session/${sessionID}/message?*`, (route) =>
    route.fulfill({
      json: { data: history.toReversed(), cursor: {} },
    }),
  )
  await page.addInitScript(() => {
    localStorage.setItem(
      "settings.v3",
      JSON.stringify({
        general: {
          newLayoutDesigns: true,
          showReasoningSummaries: true,
          editToolPartsExpanded: false,
          shellToolPartsExpanded: false,
        },
      }),
    )
    localStorage.setItem("stodex.global.dat:language", JSON.stringify({ locale: "en" }))
  })
  await page.goto(`/server/${base64Encode(fixture.serverKey)}/session/${sessionID}`)
  await expect(timeline(page).locator('[data-component="text-part"]').filter({ hasText: final })).toBeVisible()
}
