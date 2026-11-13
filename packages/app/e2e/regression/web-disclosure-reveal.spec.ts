import { expect, test, type Page } from "@playwright/test"
import {
  assistantMessage,
  historyMessages,
  partUpdated,
  reasoningPart,
  setupTimeline,
  textPart,
  toolPart,
  userMessage,
} from "../performance/timeline-stability/fixture"

async function openConversation(
  page: Page,
  options: { reducedMotion?: boolean; working?: boolean; read?: boolean } = {},
) {
  const timeline = await setupTimeline(page, {
    messages: [
      ...historyMessages(100),
      userMessage(),
      assistantMessage(
        [
          textPart("prt_reveal_01_intro", "I will actually read the latest hot lists and check their freshness."),
          reasoningPart(
            "prt_reveal_02_reasoning",
            Array.from({ length: 24 }, (_, n) => `Check freshness step ${n + 1}.`).join("\n\n"),
          ),
          toolPart(
            "prt_reveal_03_date",
            options.read ? "read" : "bash",
            "completed",
            options.read
              ? { filePath: "/project/freshness.txt" }
              : { command: "Get-Date", description: "Get current local date and time" },
            {
              output: options.read ? "Freshness data\n".repeat(80) : "2026-11-13 12:00:00 +08:00",
              metadata: { output: "2026-11-13 12:00:00 +08:00", exit: 0 },
            },
          ),
          ...(options.working
            ? []
            : [
                textPart(
                  "prt_reveal_04_answer",
                  "Following search results.\n\n" + "A later paragraph remains in the conversation.\n\n".repeat(25),
                ),
              ]),
        ],
        { completed: !options.working },
      ),
    ],
    settings: { newLayoutDesigns: true, showReasoningSummaries: true },
    viewport: { width: 1440, height: 800 },
    reducedMotion: options.reducedMotion,
  })
  const viewport = page.locator('[data-component="session-timeline"] .scroll-view__viewport')
  const group = viewport.locator(".assistant-process").last()
  const header = group.locator(":scope > .assistant-process-header")
  const dock = page.locator('[data-component="session-prompt-dock"]')
  await expect(header).toBeAttached()
  const delta = await header.evaluate((button) => {
    const viewport = button.closest<HTMLElement>(".scroll-view__viewport")!
    return button.getBoundingClientRect().bottom - viewport.getBoundingClientRect().bottom + 12
  })
  await viewport.hover()
  await page.mouse.wheel(0, delta)
  await expect(header).toBeInViewport()
  return { viewport, group, header, dock, timeline }
}

for (const reducedMotion of [false, true]) {
  test(`process opens and reopens above the composer (reduced motion ${reducedMotion})`, async ({ page }, info) => {
    const { group, header, dock, viewport } = await openConversation(page, { reducedMotion })
    const samples = []
    for (let visit = 0; visit < 2; visit++) {
      if (visit) {
        await header.click()
        await expect(header).toHaveAttribute("aria-expanded", "false")
        await group.evaluate(async (el) => {
          await Promise.all(
            el
              .getAnimations({ subtree: true })
              .filter((a) => a.effect?.getTiming().iterations !== Infinity)
              .map((a) => a.finished),
          )
        })
        const delta = await header.evaluate((button) => {
          const viewport = button.closest<HTMLElement>(".scroll-view__viewport")!
          return button.getBoundingClientRect().bottom - viewport.getBoundingClientRect().bottom + 12
        })
        await viewport.hover()
        await page.mouse.wheel(0, delta)
        await expect(header).toBeInViewport()
      }
      const top = await viewport.evaluate((el) => el.scrollTop)
      await header.click()
      await expect(header).toHaveAttribute("aria-expanded", "true")
      await expect
        .poll(
          async () =>
            (await group.boundingBox())!.y + (await group.boundingBox())!.height - (await dock.boundingBox())!.y,
        )
        .toBeLessThanOrEqual(-6)
      samples.push({ visit, before: top, after: await viewport.evaluate((el) => el.scrollTop) })
    }
    await info.attach("expansion-scroll", { body: JSON.stringify(samples), contentType: "application/json" })
  })
}

test("nested reasoning and command details reveal their lower edge", async ({ page }) => {
  const { group, header, dock } = await openConversation(page)
  await header.click()
  const reasoning = group.locator(".assistant-process-step-label")
  await reasoning.click()
  const lastLine = group.getByText("Check freshness step 24.", { exact: true })
  await expect(lastLine).toBeInViewport()
  const command = group.locator('[data-tool-part-id="prt_reveal_03_date"]')
  await command.locator(".web-tool-row").click()
  const output = command.locator(".web-tool-detail")
  await expect(output).toBeVisible()
  await expect
    .poll(
      async () =>
        (await output.boundingBox())!.y + (await output.boundingBox())!.height - (await dock.boundingBox())!.y,
    )
    .toBeLessThanOrEqual(-6)
})

test("an already visible disclosure opens without moving the reading position", async ({ page }) => {
  const { header, viewport } = await openConversation(page)
  const delta = await header.evaluate((button) => {
    const viewport = button.closest<HTMLElement>(".scroll-view__viewport")!
    return button.getBoundingClientRect().top - viewport.getBoundingClientRect().top - 100
  })
  await viewport.hover()
  await page.mouse.wheel(0, delta)
  await page.evaluate(async () => {
    for (let frame = 0; frame < 20; frame++) await new Promise(requestAnimationFrame)
  })
  await expect(header).toBeInViewport()
  const top = await viewport.evaluate((el) => el.scrollTop)
  await header.click()
  await page.evaluate(async () => {
    for (let frame = 0; frame < 35; frame++) await new Promise(requestAnimationFrame)
  })
  expect(Math.abs((await viewport.evaluate((el) => el.scrollTop)) - top)).toBeLessThan(2)
})

test("a wheel gesture cancels the pending automatic reveal", async ({ page }) => {
  const { header, viewport } = await openConversation(page)
  const intro = viewport.getByText("I will actually read the latest hot lists and check their freshness.", {
    exact: true,
  })
  await header.click()
  await viewport.hover()
  const scroll = await viewport.evaluate((el) => el.scrollTop)
  await page.mouse.wheel(0, -220)
  await expect.poll(() => viewport.evaluate((el) => el.scrollTop)).toBeLessThan(scroll - 200)
  const top = (await intro.boundingBox())!.y
  await page.evaluate(async () => {
    for (let frame = 0; frame < 35; frame++) await new Promise(requestAnimationFrame)
  })
  expect(Math.abs((await intro.boundingBox())!.y - top)).toBeLessThan(2)
})

test("revealing the latest tool keeps stream following paused", async ({ page }) => {
  const { header, group, dock, timeline, viewport } = await openConversation(page, { working: true })
  await header.click()
  const command = group.locator('[data-tool-part-id="prt_reveal_03_date"]')
  await command.locator(".web-tool-row").click()
  const output = command.locator(".web-tool-detail")
  await expect
    .poll(
      async () =>
        (await output.boundingBox())!.y + (await output.boundingBox())!.height - (await dock.boundingBox())!.y,
    )
    .toBeLessThanOrEqual(-6)
  await page.evaluate(async () => {
    for (let frame = 0; frame < 20; frame++) await new Promise(requestAnimationFrame)
  })
  const top = (await output.boundingBox())!.y
  await timeline.send(partUpdated(textPart("prt_reveal_05_after", "New search results.\n\n".repeat(40))))
  await expect(viewport.getByText("New search results.", { exact: true }).first()).toBeAttached()
  await page.evaluate(async () => {
    for (let frame = 0; frame < 20; frame++) await new Promise(requestAnimationFrame)
  })
  expect(Math.abs((await output.boundingBox())!.y - top)).toBeLessThan(2)
})

test("the hidden latest button cannot intercept clicks or keyboard focus", async ({ page }) => {
  const { viewport } = await openConversation(page, { working: true })
  const container = page.locator('[data-slot="session-jump-to-latest"]')
  const button = container.locator("button")
  if (await button.isEnabled()) await button.click()
  await expect(container).toHaveAttribute("aria-hidden", "true")
  await expect(button).toBeDisabled()
  expect(await button.evaluate((el) => getComputedStyle(el).pointerEvents)).toBe("none")
  await viewport
    .getByText("I will actually read the latest hot lists and check their freshness.", { exact: true })
    .click()
})

test("a nested file read reveals its output within the process viewport", async ({ page }) => {
  const { header, group, dock } = await openConversation(page, { read: true })
  await header.click()
  const read = group.locator('[data-timeline-part-id="prt_reveal_03_date"]')
  await read.locator(".web-tool-row").click()
  const output = read.locator(".web-tool-output")
  await expect(output).toBeVisible()
  await page.evaluate(async () => {
    for (let frame = 0; frame < 35; frame++) await new Promise(requestAnimationFrame)
  })
  await expect
    .poll(async () => {
      const bounds = (await output.boundingBox())!
      const container = (await group.locator(".assistant-process-steps").boundingBox())!
      return bounds.y + bounds.height - Math.min(container.y + container.height, (await dock.boundingBox())!.y)
    })
    .toBeLessThanOrEqual(1)
})
