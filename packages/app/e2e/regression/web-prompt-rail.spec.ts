import { test, expect } from "@playwright/test"
import { historyMessages, setupTimeline } from "../performance/timeline-stability/fixture"

test("prompt ticks expand by proximity, preview the matching turn, persist bookmarks and navigate", async ({
  page,
}) => {
  const messages = historyMessages(8)
  messages.forEach((entry, i) => {
    const part = entry.parts[0]
    if (entry.info.role === "user" && part?.type === "text") part.text = `Question ${i / 2 + 1}`
    if (i === 7 && part?.type === "text") part.text = '**Historical response 3.**\n\n<svg width="300" height="300"><path d="M0 0h300v300Z"/></svg>\n\n`Finished`.'
  })
  await setupTimeline(page, { messages, viewport: { width: 1700, height: 940 }, settings: { newLayoutDesigns: true } })
  const rail = page.getByRole("navigation", { name: "User messages" })
  const ticks = rail.getByRole("button")
  await expect(ticks).toHaveCount(8)
  const widths = () =>
    ticks.evaluateAll((nodes) => nodes.map((el) => Math.round(el.querySelector("i")!.getBoundingClientRect().width)))
  await expect.poll(widths).toEqual(Array(8).fill(6))
  await ticks.nth(3).hover()
  await expect.poll(widths).toEqual([10, 14, 20, 26, 20, 14, 10, 6])
  const preview = page.locator(".web-prompt-preview")
  await expect(preview.locator("strong")).toHaveText("Question 4")
  await expect(preview).toContainText("Historical response 3.")
  await expect(preview.locator(".web-prompt-excerpt")).toHaveText("Historical response 3. Finished.")
  await expect(preview.locator(".web-prompt-excerpt *")).toHaveCount(0)
  expect((await preview.boundingBox())!.width).toBe(320)
  await preview.getByRole("button", { name: "Bookmark turn" }).click()
  await expect(ticks.nth(3)).toHaveAttribute("data-bookmark", /.*/)
  await ticks.nth(1).click()
  await expect(page).toHaveURL(/#message-msg_00001_history_a_user$/)
  await expect(page.getByText("Question 2", { exact: true }).first()).toBeInViewport()
  await page.reload()
  await expect(ticks.nth(3)).toHaveAttribute("data-bookmark", /.*/)
  await page.setViewportSize({ width: 800, height: 760 })
  await expect(rail).toBeHidden()
})

test("long prompt indexes keep a bounded number of ticks while scrolling and scrubbing", async ({ page }) => {
  await setupTimeline(page, {
    messages: historyMessages(400),
    viewport: { width: 1700, height: 940 },
    settings: { newLayoutDesigns: true },
  })
  const rail = page.getByRole("navigation", { name: "User messages" })
  const ticks = rail.getByRole("button")
  const last = rail.getByRole("button", { name: "Jump to user message 400", exact: true })
  await expect(last).toBeInViewport()
  expect(await ticks.count()).toBeLessThanOrEqual(72)
  const box = (await rail.boundingBox())!
  const x = box.x + 8
  const y = box.y + Math.floor(box.height / 2)
  await page.mouse.move(x, y)
  await page.mouse.wheel(0, -1400)
  await expect(last).toHaveCount(0)
  const first = ticks.first()
  await expect(first).toHaveAttribute("data-prompt-id", /msg_00[12]/)
  await page.mouse.move(x, y + 10)
  await page.mouse.down()
  await page.mouse.move(x, y + 40, { steps: 3 })
  await page.mouse.up()
  const selected = rail.locator("[data-preview]")
  await expect(selected).toHaveCount(1)
  const id = await selected.getAttribute("data-prompt-id")
  await expect(page).toHaveURL(new RegExp(`#message-${id}$`))
  expect(await ticks.count()).toBeLessThanOrEqual(72)
})
