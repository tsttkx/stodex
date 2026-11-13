import { expect, test, type Locator, type Page } from "@playwright/test"
import { base64Encode } from "@stodex-ai/core/util/encode"
import { fixture } from "../smoke/session-timeline.fixture"
import { mockStodexServer } from "../utils/mock-server"
import {
  assistantMessage,
  reasoningPart,
  session,
  sessionID,
  textPart,
  toolPart,
  userMessage,
} from "../performance/timeline-stability/fixture"

test("Web process disclosures retain their names and support keyboard expansion with visible focus", async ({
  page,
}) => {
  await openConversation(page)
  const process = page.locator(".assistant-process")
  const header = process.locator(".assistant-process-header")
  await expect(header).toHaveAccessibleName(/Thought.*steps/)
  await toggleWithKeyboard(header)
  await page.keyboard.press("Tab")
  await expect(process.locator(".assistant-process-steps")).toBeFocused()
  await page.keyboard.press("Tab")
  // Projected parts retain stable ID order: this fixture displays Read, Task,
  // then Thinking. Follow the actual tab sequence instead of the seed array.
  const context = process.locator(".web-context-group > button")
  await expect(context).toBeFocused()
  await toggleWithKeyboard(context)
  await page.keyboard.press("Tab")
  const read = process.locator('[data-timeline-part-id="prt_polish_read"] .web-tool-row')
  await expect(read).toBeFocused()
  await toggleWithKeyboard(read)
  await expect(process.locator('[data-timeline-part-id="prt_polish_read"] pre')).toContainText("source line 1")
  await read.press("Space")
  await expect(read).toHaveAttribute("aria-expanded", "false")
  await page.keyboard.press("Tab")
  const task = process.locator('[data-tool-part-id="prt_polish_task"] > .web-tool-row')
  await expect(task).toBeFocused()
  await toggleWithKeyboard(task)
  await expect(process.locator('[data-component="task-tool-card"]')).toBeVisible()
  await task.press("Space")
  await expect(task).toHaveAttribute("aria-expanded", "false")
  await page.keyboard.press("Tab")
  const thought = process.locator(".assistant-process-step-label")
  await expect(thought).toBeFocused()
  expect(await thought.evaluate((element) => element.matches(":focus-visible"))).toBe(true)
  expect(
    await thought.evaluate((element) => {
      const style = getComputedStyle(element)
      return style.outlineStyle !== "none" && parseFloat(style.outlineWidth) > 0
    }),
  ).toBe(true)
  await toggleWithKeyboard(thought)
  await expect(process.locator('[data-component="reasoning-part"]')).toContainText("Verify the boundary")
  await thought.press("Space")
  await expect(process.locator('[data-component="reasoning-part"]')).toHaveCount(0)
  await header.focus()
  await header.press("Space")
  await expect(header).toHaveAttribute("aria-expanded", "false")
  await expect(process.locator(".assistant-process-steps")).toHaveAttribute("inert", "")
  await expect(header).toBeFocused()
})

test("Narrow Web process rows keep disclosures and copy actions reachable with aligned Task results", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 })
  await openConversation(page)
  const process = page.locator(".assistant-process")
  await process.locator(".assistant-process-header").click()
  await process.locator(".assistant-process-step-label").click()
  await process.locator(".web-context-group > button").click()
  await process.locator('[data-timeline-part-id="prt_polish_read"] .web-tool-row').click()
  const task = process.locator('[data-tool-part-id="prt_polish_task"]')
  await task.locator(".web-tool-row").click()
  await expect(task.locator('[data-component="task-tool-card"]')).toBeVisible()
  const actions = task.locator(".web-tool-detail > .web-tool-actions")
  const output = task.locator('.web-tool-detail > [data-component="tool-output"]')
  await expect(output).toContainText("Verified the source boundary")
  expect(Math.abs((await actions.boundingBox())!.x - (await output.boundingBox())!.x)).toBeLessThan(1)

  for (const row of await process
    .locator(".assistant-process-header, .assistant-process-step-label, .web-tool-row")
    .all()) {
    await row.scrollIntoViewIfNeeded()
    const bounds = await row.boundingBox()
    const arrow = await row.locator(":scope > .web-disclosure-chevron").boundingBox()
    expect(bounds!.x).toBeGreaterThanOrEqual(0)
    expect(bounds!.x + bounds!.width).toBeLessThanOrEqual(390)
    expect(arrow!.width).toBeGreaterThan(0)
    expect(arrow!.x).toBeGreaterThanOrEqual(bounds!.x)
    expect(arrow!.x + arrow!.width).toBeLessThanOrEqual(bounds!.x + bounds!.width)
    // Normal hit testing must work; a visually present but clipped disclosure is not sufficient.
    await row.click({ trial: true })
  }
  for (const button of await process.locator(".web-tool-actions button").all()) {
    await button.scrollIntoViewIfNeeded()
    const bounds = await button.boundingBox()
    expect(bounds!.x).toBeGreaterThanOrEqual(0)
    expect(bounds!.x + bounds!.width).toBeLessThanOrEqual(390)
    await button.click({ trial: true })
  }
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
})

test("Narrow Web long tool output scrolls within its detail without moving the conversation", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  await openConversation(page)
  const process = page.locator(".assistant-process")
  await process.locator(".assistant-process-header").click()
  await process.locator(".web-context-group > button").click()
  await process.locator('[data-timeline-part-id="prt_polish_read"] .web-tool-row').click()
  const output = process.locator('[data-timeline-part-id="prt_polish_read"] pre')
  await output.scrollIntoViewIfNeeded()
  await output.hover()
  const viewport = page.locator('[data-component="session-timeline"] .scroll-view__viewport').first()
  const outer = await viewport.evaluate((element) => element.scrollTop)
  await page.mouse.wheel(0, 160)
  await expect.poll(() => output.evaluate((element) => element.scrollTop)).toBeGreaterThan(0)
  expect(await viewport.evaluate((element) => element.scrollTop)).toBe(outer)
  await page.mouse.wheel(160, 0)
  await expect.poll(() => output.evaluate((element) => element.scrollLeft)).toBeGreaterThan(0)
  expect(await viewport.evaluate((element) => element.scrollTop)).toBe(outer)
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
})

async function toggleWithKeyboard(button: Locator) {
  await expect(button).toHaveAttribute("aria-expanded", "false")
  const label = (await button.innerText()).replace(/\s+/g, " ").trim()
  await expect(button).toHaveAccessibleName(label)
  const arrow = button.locator(":scope > .web-disclosure-chevron")
  await expect(arrow).toHaveAttribute("aria-hidden", "true")
  const collapsed = await arrow.evaluate((element) => getComputedStyle(element).transform)
  await button.press("Enter")
  await expect(button).toHaveAttribute("aria-expanded", "true")
  await expect(button).toHaveAccessibleName(label)
  await expect.poll(() => arrow.evaluate((element) => getComputedStyle(element).transform)).not.toBe(collapsed)
  await button.press("Space")
  await expect(button).toHaveAttribute("aria-expanded", "false")
  await expect.poll(() => arrow.evaluate((element) => getComputedStyle(element).transform)).toBe(collapsed)
  await button.press("Enter")
  await expect(button).toHaveAttribute("aria-expanded", "true")
}

async function openConversation(page: Page) {
  await mockStodexServer(page, {
    sessions: [session()],
    directory: session().directory,
    project: fixture.project,
    provider: fixture.provider,
    sessionStatus: { [sessionID]: { type: "idle" } },
    pageMessages: () => ({
      items: [
        userMessage(),
        assistantMessage([
          reasoningPart("prt_polish_thought", `Verify the boundary. ${"Check the source before editing. ".repeat(10)}`),
          toolPart(
            "prt_polish_read",
            "read",
            "completed",
            { filePath: `src/${"deeply-nested-".repeat(12)}source.ts` },
            {
              output: Array.from(
                { length: 100 },
                (_, index) => `source line ${index + 1}: ${"unwrapped source content ".repeat(20)}`,
              ).join("\n"),
            },
          ),
          toolPart(
            "prt_polish_task",
            "task",
            "completed",
            { subagent_type: "explore", description: "Review the source boundary and return the verified result" },
            { output: "Verified the source boundary. No changes required." },
          ),
          textPart("prt_polish_answer", "The source review is complete."),
        ]),
      ],
    }),
  })
  await page.addInitScript(() =>
    localStorage.setItem(
      "settings.v3",
      JSON.stringify({ general: { newLayoutDesigns: true, showReasoningSummaries: true } }),
    ),
  )
  await page.goto(`/server/${base64Encode(fixture.serverKey)}/session/${sessionID}`)
}
