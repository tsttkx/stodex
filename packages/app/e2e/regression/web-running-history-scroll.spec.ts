import { expect, test } from "@playwright/test"
import {
  assistantMessage,
  historyMessages,
  partDelta,
  reasoningPart,
  setupTimeline,
  textPart,
  userMessage,
} from "../performance/timeline-stability/fixture"

test("a running conversation stays responsive through repeated history visits and returns", async ({ page }) => {
  const history = historyMessages(300)
  history.forEach(({ info, parts }) => {
    if (info.role !== "assistant" || parts[0]?.type !== "text") return
    parts[0].text += "\n\n| Source | Status |\n| --- | --- |\n" + "| hot list | checked |\n".repeat(12)
  })
  const live = textPart("prt_busy_history_02_live", "The real-time search is still running.")
  const timeline = await setupTimeline(page, {
    messages: [
      ...history,
      userMessage(),
      assistantMessage([reasoningPart("prt_busy_history_01_reasoning", "Checking source freshness."), live], {
        completed: false,
      }),
    ],
    settings: { newLayoutDesigns: true },
  })
  const viewport = page.locator('[data-component="session-timeline"] .scroll-view__viewport')
  const reply = viewport.getByText(live.text, { exact: false }).last()
  const input = page.locator('[contenteditable="true"]').first()
  await expect(reply).toBeInViewport()
  for (let cycle = 0; cycle < 4; cycle++) {
    await viewport.hover()
    for (let step = 0; step < 8; step++) {
      await page.mouse.wheel(0, -900)
      await timeline.send(partDelta(live.id, ` Reading source ${cycle * 8 + step + 1}.`))
    }
    await expect(reply).not.toBeInViewport()
    await page.getByRole("button", { name: "Jump to latest", exact: true }).click({ timeout: 5000 })
    await expect(reply).toBeInViewport()
    await reply.click({ position: { x: 30, y: 10 }, timeout: 5000 })
    await reply.dblclick({ position: { x: 30, y: 10 }, timeout: 5000 })
    await timeline.send(partDelta(live.id, " More live results."))
    await input.fill(`Responsive after history visit ${cycle + 1}`, { timeout: 5000 })
  }
  await expect(input).toContainText("Responsive after history visit 4")
  await input.fill("")
  await expect(page.getByRole("button", { name: "Stop", exact: true })).toBeVisible()
})
