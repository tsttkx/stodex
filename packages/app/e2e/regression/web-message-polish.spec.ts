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

// Match visible Chrome: headless Chromium otherwise suppresses native scrollbar painting.
test.use({ launchOptions: { ignoreDefaultArgs: ["--hide-scrollbars"] } })

test("Web process disclosures retain their names and support keyboard expansion with visible focus", async ({
  page,
}) => {
  await openConversation(page)
  const process = page
    .locator(".assistant-process")
    .filter({ has: page.getByRole("button", { name: "Inspected a file", exact: true }) })
  const header = process.locator(".assistant-process-header")
  await expect(header).toHaveAccessibleName("Inspected a file")
  await toggleWithKeyboard(header)
  await page.keyboard.press("Tab")
  await expect(process.locator(".assistant-process-steps")).toBeFocused()
  await page.keyboard.press("Tab")
  const read = process.locator('[data-timeline-part-id="prt_polish_01_read"] .web-tool-row')
  await expect(read).toBeFocused()
  await toggleWithKeyboard(read)
  await expect(process.locator('[data-timeline-part-id="prt_polish_01_read"] pre')).toContainText("source line 1")
  await read.press("Space")
  await expect(read).toHaveAttribute("aria-expanded", "false")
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
  const agent = page.getByRole("button", { name: /source boundary.*completed/i })
  await agent.focus()
  await agent.press("Enter")
  await expect(page.locator('[data-component="web-subagents"]')).toBeVisible()
  await expect(page.locator('[data-tool-part-id="prt_polish_03_task"]')).toHaveCount(0)
})

test("Narrow Web process rows keep disclosures and copy actions reachable with subagents in the side panel", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 })
  await openConversation(page)
  const process = page
    .locator(".assistant-process")
    .filter({ has: page.getByRole("button", { name: "Inspected a file", exact: true }) })
  await process.locator(".assistant-process-header").click()
  await process.locator(".assistant-process-step-label").click()
  await process.locator('[data-timeline-part-id="prt_polish_01_read"] .web-tool-row').click()
  await page.getByRole("button", { name: /source boundary.*completed/i }).click()
  await expect(page.locator('[data-component="web-subagents"]')).toBeVisible()
  await page.locator('[data-action="subagents-close"]').click()
  await expect(page.locator('[data-tool-part-id="prt_polish_03_task"]')).toHaveCount(0)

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
  for (const button of await page.locator(".assistant-process .web-tool-actions button:visible").all()) {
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
  const process = page
    .locator(".assistant-process")
    .filter({ has: page.getByRole("button", { name: "Inspected a file", exact: true }) })
  await process.locator(".assistant-process-header").click()
  await process.locator('[data-timeline-part-id="prt_polish_01_read"] .web-tool-row').click()
  await expect(process.locator(".web-read-pagination")).toHaveCount(0)
  const output = process.locator('[data-timeline-part-id="prt_polish_01_read"] pre')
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

test("closing an activity group resets its nested read and thinking disclosures", async ({ page }) => {
  await openConversation(page)
  const group = page
    .locator(".assistant-process")
    .filter({ has: page.getByRole("button", { name: "Inspected a file", exact: true }) })
  const header = group.locator(".assistant-process-header")
  const read = group.locator('[data-timeline-part-id="prt_polish_01_read"] .web-tool-row')
  const thought = group.locator(".assistant-process-step-label")
  await header.click()
  await expect(thought.locator('[data-activity-icon="thinking"]')).toBeVisible()
  await expect(thought.locator(".assistant-process-step-tag")).toHaveCount(0)
  const icon = thought.locator('[data-activity-icon="thinking"]')
  await page.mouse.move(0, 0)
  const toolColor = await read.locator("svg").first().evaluate((element) => getComputedStyle(element).color)
  await expect(icon).toHaveCSS("color", toolColor)
  await expect(thought.locator(".assistant-process-step-preview")).toHaveCSS("color", toolColor)
  await thought.hover()
  await expect(icon).toHaveCSS("color", "rgb(41, 42, 45)")
  await page.mouse.move(0, 0)
  await expect(icon).toHaveCSS("color", toolColor)
  await read.click()
  await thought.click()
  await expect(read).toHaveAttribute("aria-expanded", "true")
  await expect(thought).toHaveAttribute("aria-expanded", "true")
  await header.click()
  await header.click()
  for (const row of [read, thought]) {
    await expect(row).toHaveCSS("min-height", "24px")
    await expect(row).toHaveCSS("line-height", "20px")
  }
  const preview = (await thought.locator(".assistant-process-step-preview").boundingBox())!
  const arrow = (await thought.locator(".web-disclosure-chevron").boundingBox())!
  expect(arrow.x).toBeGreaterThanOrEqual(preview.x + preview.width - 1)
  await expect(read).toHaveAttribute("aria-expanded", "false")
  await expect(thought).toHaveAttribute("aria-expanded", "false")
  await expect(group.locator("pre")).toHaveCount(0)
  await read.click()
  await expect(group.locator("pre")).toBeVisible()
})

test("tool scrollbars stay light over the body and darken only on the thumb", async ({ page }) => {
  await openConversation(page)
  const group = page
    .locator(".assistant-process")
    .filter({ has: page.getByRole("button", { name: "Inspected a file", exact: true }) })
  await group.locator(".assistant-process-header").click()
  await group.locator('[data-timeline-part-id="prt_polish_01_read"] .web-tool-row').click()
  const output = group.locator("pre").first()
  await group.evaluate(async (element) => {
    await Promise.all(element.getAnimations({ subtree: true }).map((animation) => animation.finished))
  })
  await output.scrollIntoViewIfNeeded()
  expect(await output.evaluate((element) => getComputedStyle(element).scrollbarWidth)).toBe("auto")
  const box = (await output.boundingBox())!
  const clip = { x: box.x + box.width - 8, y: box.y + 4, width: 8, height: 20 }
  await page.mouse.move(0, 0)
  const normalPixels = await page.screenshot({ clip })
  await page.mouse.move(box.x + 30, box.y + 30)
  expect((await page.screenshot({ clip })).equals(normalPixels)).toBe(true)
  await page.screenshot({ path: test.info().outputPath("scrollbar-body-hover.png") })
  await page.mouse.move(box.x + box.width - 4, box.y + 12)
  const hoverPixels = await page.screenshot({ clip })
  expect(normalPixels.equals(hoverPixels)).toBe(false)
  await page.screenshot({ path: test.info().outputPath("scrollbar-thumb-hover.png") })
  await page.mouse.move(box.x + 30, box.y + 30)
  expect((await page.screenshot({ clip })).equals(normalPixels)).toBe(true)
  await page.mouse.move(box.x + box.width - 4, box.y + 12)
  await page.mouse.down()
  await page.mouse.move(box.x + box.width - 4, box.y + 45, { steps: 4 })
  await page.mouse.up()
  await expect.poll(() => output.evaluate((element) => element.scrollTop)).toBeGreaterThan(0)
})

async function toggleWithKeyboard(button: Locator) {
  await expect(button).toHaveAttribute("aria-expanded", "false")
  const label = (await button.getAttribute("aria-label")) ?? (await button.innerText()).replace(/\s+/g, " ").trim()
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
          reasoningPart(
            "prt_polish_02_thought",
            `Verify the boundary. ${"Check the source before editing. ".repeat(10)}`,
          ),
          toolPart(
            "prt_polish_01_read",
            "read",
            "completed",
            { filePath: `src/${"deeply-nested-".repeat(12)}source.ts` },
            {
              metadata: { type: "text-page", offset: 1, truncated: false },
              output: Array.from(
                { length: 100 },
                (_, index) => `source line ${index + 1}: ${"unwrapped source content ".repeat(20)}`,
              ).join("\n"),
            },
          ),
          toolPart(
            "prt_polish_03_task",
            "task",
            "completed",
            { subagent_type: "explore", description: "Review the source boundary and return the verified result" },
            {
              output: "Verified the source boundary. No changes required.",
              metadata: { taskID: "task_polish", status: "completed", description: "Review the source boundary" },
            },
          ),
          textPart("prt_polish_04_answer", "The source review is complete."),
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
