import { expect, test } from "@playwright/test"
import { assistantMessage, historyMessages, partDelta, setupTimeline, textPart, userMessage } from "../performance/timeline-stability/fixture"

test("double-clicking a reply keeps the streaming page responsive", async ({ page }) => {
  const live = textPart("prt_selection_live", "Streaming response keeps arriving while selecting these words.")
  const timeline = await setupTimeline(page, {
    messages: [...historyMessages(150), userMessage(), assistantMessage([live], { completed: false })],
    settings: { newLayoutDesigns: true },
  })
  const viewport = page.locator('[data-component="session-timeline"] .scroll-view__viewport')
  const paragraph = viewport.getByText(live.text, { exact: false }).last()
  await expect(paragraph).toBeInViewport()
  const thinking = viewport.locator('[data-slot="session-turn-thinking"] [data-component="text-shimmer"]')
  const dock = page.locator('[data-component="session-prompt-dock"]')
  await expect.poll(async () => {
    const label = (await thinking.boundingBox())!
    return (await dock.boundingBox())!.y - label.y - label.height
  }).toBeGreaterThanOrEqual(19.5)
  await timeline.send(partDelta(live.id, " More streaming text."))
  const before = await paragraph.boundingBox()
  const row = paragraph.locator('xpath=ancestor::*[@data-timeline-key][1]')
  const layoutBefore = await row.evaluate(el => (el as HTMLElement).style.position)
  await paragraph.click({ position: { x: 30, y: 10 } })
  expect(await row.evaluate(el => (el as HTMLElement).style.position)).toBe(layoutBefore)
  await paragraph.dblclick({ position: { x: 30, y: 10 }, timeout: 5000 })
  await expect.poll(() => page.evaluate(() => window.getSelection()?.isCollapsed), { timeout: 5000 }).toBe(false)
  const layoutAfter = await row.evaluate(el => (el as HTMLElement).style.position)
  expect(layoutAfter).toBe(layoutBefore)
  for (let index = 0; index < 12; index++) {
    await timeline.send(partDelta(live.id, `\n\nContinuation ${index}. More information.`))
    await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => resolve())))
  }
  await expect(viewport.getByText("Continuation 11. More information.", { exact: true })).toBeAttached()
  expect(Math.abs((await paragraph.boundingBox())!.y - before!.y)).toBeLessThan(2)
  await page.locator('[contenteditable="true"]').first().fill("Page is still responsive")
})
