import { expect, test } from "@playwright/test"
import {
  assistantMessage,
  historyMessages,
  partDelta,
  setupTimeline,
  textPart,
  toolPart,
  userMessage,
} from "../performance/timeline-stability/fixture"

for (const working of [false, true]) {
  test(`a short expanded process passes wheel input to its conversation while working=${working}`, async ({ page }) => {
    const live = textPart("prt_nested_live", "Reviewing original source.")
    const stream = await setupTimeline(page, {
      messages: [
        ...historyMessages(45),
        userMessage(),
        assistantMessage(
          [
            live,
            ...[0, 1].map((index) =>
              toolPart(
                `prt_nested_read_${index}`,
                "read",
                "completed",
                { filePath: `src/source-${index}.ts` },
                { output: "Source checked." },
              ),
            ),
          ],
          { completed: !working },
        ),
      ],
      reducedMotion: true,
    })
    const viewport = page.locator('[data-component="session-timeline"] .scroll-view__viewport')
    const header = viewport.locator(".assistant-process-header").last()
    await header.click()
    const steps = viewport.locator(".assistant-process-steps").last()
    await expect(steps).toBeVisible()
    await expect.poll(() => steps.evaluate((el) => el.scrollHeight - el.clientHeight)).toBeLessThan(2)
    await steps.hover()
    const before = await viewport.evaluate((el) => el.scrollTop)
    expect(before).toBeGreaterThan(400)
    await page.mouse.wheel(0, -180)
    await expect.poll(() => viewport.evaluate((el) => el.scrollTop)).toBeLessThan(before - 100)
    const stopped = await viewport.evaluate((el) => el.scrollTop)
    if (working) {
      await stream.send(partDelta(live.id, " More evidence is arriving."))
      await expect(
        viewport.getByText("Reviewing original source. More evidence is arriving.", { exact: true }),
      ).toBeAttached()
      await expect.poll(() => viewport.evaluate((el) => el.scrollTop)).toBeCloseTo(stopped, 0)
    }
  })
}

test("a long process scrolls internally and hands an upward wheel to the conversation at its top", async ({ page }) => {
  await setupTimeline(page, {
    messages: [
      ...historyMessages(45),
      userMessage(),
      assistantMessage([
        textPart("prt_nested_long", "Inspecting the original sources."),
        ...Array.from({ length: 28 }, (_, index) =>
          toolPart(
            `prt_nested_long_${index}`,
            "read",
            "completed",
            { filePath: `src/long-${index}.ts` },
            { output: "Checked." },
          ),
        ),
      ]),
    ],
    reducedMotion: true,
  })
  const viewport = page.locator('[data-component="session-timeline"] .scroll-view__viewport')
  await viewport.locator(".assistant-process-header").last().click()
  const steps = viewport.locator(".assistant-process-steps").last()
  await expect.poll(() => steps.evaluate((el) => el.scrollHeight - el.clientHeight)).toBeGreaterThan(300)
  await steps.hover()
  const outer = await viewport.evaluate((el) => el.scrollTop)
  await page.mouse.wheel(0, 240)
  await expect.poll(() => steps.evaluate((el) => el.scrollTop)).toBeGreaterThan(100)
  expect(await viewport.evaluate((el) => el.scrollTop)).toBeCloseTo(outer, 0)
  await page.mouse.wheel(0, -100000)
  await expect.poll(() => steps.evaluate((el) => el.scrollTop)).toBe(0)
  const before = await viewport.evaluate((el) => el.scrollTop)
  await page.mouse.wheel(0, -180)
  await expect.poll(() => viewport.evaluate((el) => el.scrollTop)).toBeLessThan(before - 100)
})

for (const direction of [-1, 1]) {
  test(`nested tool output hands wheel input through the process boundary in direction ${direction}`, async ({
    page,
  }) => {
    await setupTimeline(page, {
      messages: [
        ...historyMessages(45),
        userMessage(),
        assistantMessage([
          ...Array.from({ length: 24 }, (_, index) =>
            toolPart(
              `prt_boundary_read_${index}`,
              "read",
              "completed",
              { filePath: `src/boundary-${index}.ts` },
              { output: "Original source line.\n".repeat(100) },
            ),
          ),
            textPart("prt_zz_boundary_after", "Following reply paragraph.\n\n".repeat(40)),
        ]),
      ],
      reducedMotion: true,
    })
    const viewport = page.locator('[data-component="session-timeline"] .scroll-view__viewport')
    await viewport.locator(".assistant-process-header").last().click()
    const steps = viewport.locator(".assistant-process-steps").last()
    const buttons = steps.locator(".web-context-group .web-tool-row")
    await (direction < 0 ? buttons.first() : buttons.last()).click()
    const output = steps.locator("pre[data-scrollable]").first()
    await expect(output).toBeVisible()
    await output.hover()
    // Start at the requested nested boundary; the gesture itself uses native wheel input.
    await output.evaluate((el, direction) => {
      el.scrollTop = direction < 0 ? 0 : el.scrollHeight
    }, direction)
    await steps.evaluate((el, direction) => {
      el.scrollTop = direction < 0 ? 60 : el.scrollHeight
    }, direction)
    if (direction < 0) {
      const outer = await viewport.evaluate((el) => el.scrollTop)
      await page.mouse.wheel(0, -20)
      await expect.poll(() => steps.evaluate((el) => el.scrollTop)).toBeLessThan(50)
      expect(await viewport.evaluate((el) => el.scrollTop)).toBeCloseTo(outer, 0)
      await steps.evaluate((el) => {
        el.scrollTop = 0
      })
    }
    const before = await viewport.evaluate((el) => el.scrollTop)
    const available = await viewport.evaluate(
      (el, direction) => (direction < 0 ? el.scrollTop : el.scrollHeight - el.clientHeight - el.scrollTop),
      direction,
    )
    expect(available).toBeGreaterThan(300)
    await page.mouse.wheel(0, direction * 180)
    await expect
      .poll(() => viewport.evaluate((el, before) => Math.abs(el.scrollTop - before), before))
      .toBeGreaterThan(100)
    expect(Math.sign((await viewport.evaluate((el) => el.scrollTop)) - before)).toBe(direction)
  })
}
