import { expect, test } from "@playwright/test"
import {
  assistantMessage,
  directory,
  historyMessages,
  sessionID,
  setupTimeline,
  textPart,
  userMessage,
} from "../performance/timeline-stability/fixture"

function compactEvent(type: "started" | "delta" | "ended" | "failed", properties: Record<string, unknown> = {}) {
  return `data: ${JSON.stringify({
    directory,
    payload: {
      id: `evt_compact_reference_${type}_${properties.responseLength ?? 0}`,
      type: `session.next.compaction.${type}`,
      properties: {
        sessionID,
        messageID: "msg_compact_reference",
        timestamp: Date.now(),
        reason: "auto",
        ...properties,
      },
    },
  })}\n\n`
}

test("active compaction reuses thinking text shimmer without a progress bar or delta redraws", async ({ page }) => {
  const timeline = await setupTimeline(page, {
    messages: [
      ...historyMessages(100),
      userMessage(),
      assistantMessage([textPart("prt_compact_reference", "Sources and user constraints are preserved.")], {
        completed: false,
      }),
    ],
    settings: { newLayoutDesigns: true },
    viewport: { width: 1280, height: 800 },
    locale: "zh",
  })
  const requests: string[] = []
  page.on("request", (request) => {
    if (request.method() === "POST") requests.push(request.url())
  })
  const thinking = page.locator('[data-slot="session-turn-thinking"]')
  await expect(thinking).toBeVisible()
  const before = (await thinking.boundingBox())!
  await timeline.transport.writeRaw(compactEvent("started", { timestamp: Date.now() - 73_000 }))
  const progress = page.locator('[data-component="compact-progress"]')
  const shimmer = progress.locator('[data-component="text-shimmer"]')
  await expect(shimmer).toHaveAttribute("aria-label", "正在压缩上下文 · 可能需要几分钟")
  await expect(shimmer).toHaveAttribute("data-active", "true")
  const sweep = shimmer.locator('[data-slot="text-shimmer-char-shimmer"]')
  await expect(sweep).toHaveCSS("animation-iteration-count", "infinite")
  await expect(sweep).toHaveCSS("background-image", /rgb\(255, 255, 255\)/)
  await expect(progress.locator('[data-activity-icon="context"] circle')).toHaveCount(2)
  const position = await sweep.evaluate(element => getComputedStyle(element).backgroundPosition)
  await timeline.settle(8)
  expect(await sweep.evaluate(element => getComputedStyle(element).backgroundPosition)).not.toBe(position)
  expect(
    await progress.evaluate(
      (element) =>
        !!element.closest('[data-slot="session-turn-thinking"]') &&
        !!element.closest('[data-component="session-timeline"]'),
    ),
  ).toBe(true)
  await expect(thinking).toHaveCount(1)
  const after = (await thinking.boundingBox())!
  expect(Math.abs(after.x - before.x)).toBeLessThan(1)
  expect(Math.abs(after.y - before.y)).toBeLessThan(2)
  await expect(page.locator('[data-component="session-composer"] [data-component="compact-progress"]')).toHaveCount(0)
  const probe = await progress.evaluateHandle((element) => {
    const mutations: MutationRecord[] = []
    const observer = new MutationObserver((records) => mutations.push(...records))
    observer.observe(element, { subtree: true, childList: true, attributes: true, characterData: true })
    return () => {
      observer.disconnect()
      return mutations.length
    }
  })
  for (let index = 0; index < 20; index++) {
    await timeline.transport.writeRaw(compactEvent("delta", { text: "x", responseLength: 11549 + index }))
  }
  await expect(progress.getByRole("progressbar")).toHaveCount(0)
  await expect(progress.locator(".web-compact-track, .web-compact-count, [data-slot=compact-tip]")).toHaveCount(0)
  expect(
    await progress.evaluate((element) =>
      element.getAnimations({ subtree: true }).some((animation) => animation.playState === "running"),
    ),
  ).toBe(true)
  expect(await probe.evaluate((stop) => stop())).toBe(0)
  expect((await progress.boundingBox())!.height).toBeLessThanOrEqual(40)
  await page.screenshot({ path: test.info().outputPath("compact-reference.png") })
  await progress.screenshot({ path: test.info().outputPath("compact-running-row.png") })
  await page.locator('[contenteditable="true"]').first().fill("Draft stays editable during compaction")
  expect(requests).toEqual([])
  const viewport = page.locator('[data-component="session-timeline"] .scroll-view__viewport')
  await viewport.hover()
  for (let index = 0; index < 3; index++) await page.mouse.wheel(0, -1200)
  await expect(progress).not.toBeInViewport()
  await timeline.settle(10)
  const reading = await viewport.evaluate(element => element.scrollTop)
  for (let index = 0; index < 10; index++) {
    await timeline.transport.writeRaw(compactEvent("delta", { text: "x", responseLength: 12000 + index }))
  }
  expect(Math.abs(await viewport.evaluate(element => element.scrollTop) - reading)).toBeLessThan(2)
  await page.locator('[data-slot="session-jump-to-latest"] button').click()
  await expect(progress).toBeInViewport()
  await expect(page.locator('[data-component="compact-progress"]')).toHaveCount(1)
})

for (const [locale, width, caption] of [
  ["en", 480, "Compacting context · This may take a few minutes"],
  ["zh", 390, "正在压缩上下文 · 可能需要几分钟"],
] as const)
  test(`the reference status line fits ${width}px in ${locale} without wrapping into controls`, async ({ page }) => {
    const timeline = await setupTimeline(page, {
      settings: { newLayoutDesigns: true },
      viewport: { width, height: 800 },
      reducedMotion: true,
      locale,
    })
    await timeline.transport.writeRaw(compactEvent("started"))
    const progress = page.locator('[data-component="compact-progress"]')
    await expect(progress).toContainText(caption)
    expect(await progress.evaluate((element) => !!element.closest('[data-slot="session-turn-thinking"]'))).toBe(true)
    await expect(progress.getByRole("progressbar")).toHaveCount(0)
    expect(await progress.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true)
    await page.screenshot({ path: test.info().outputPath("compact-narrow.png") })
  })

test("completion leaves one durable reference notice in the message stream", async ({ page }) => {
  const prompt = userMessage()
  const timeline = await setupTimeline(page, {
    messages: [prompt, assistantMessage()],
    settings: { newLayoutDesigns: true },
    locale: "zh",
  })
  const compact = {
    id: "msg_compact_reference",
    type: "compaction",
    reason: "auto",
    summary: "Summary",
    recent: "",
    tokenEstimate: { before: 160000, after: 10000 },
    time: { created: Date.now() },
  }
  await timeline.transport.writeRaw(compactEvent("started"))
  await expect(page.locator('[data-component="compact-progress"]')).toBeVisible()
  await page.route(`**/api/session/${sessionID}/message?*`, (route) =>
    route.fulfill({
      json: {
        data: [
          compact,
          { id: prompt.info.id, type: "user", text: "Build the timeline stability matrix.", time: { created: 1 } },
        ],
        cursor: {},
      },
    }),
  )
  await timeline.transport.writeRaw(
    compactEvent("ended", { text: compact.summary, recent: compact.recent, tokenEstimate: compact.tokenEstimate }),
  )
  const notice = page.locator(".web-compaction-notice")
  await expect(notice).toHaveText("上下文已自动压缩")
  await expect(notice.locator('[data-activity-icon="context"] circle')).toHaveCount(2)
  expect(await notice.evaluate(element => element.getAnimations({ subtree: true }).length)).toBe(0)
  await expect(page.locator('[data-component="compact-progress"]')).toHaveCount(0)
  await expect(notice).toHaveCount(1)
  await page.evaluate(() => {
    const end = performance.now() + 1100
    while (performance.now() < end) {
      /* blocked renderer */
    }
  })
  await expect(notice).toBeVisible()
  await page.reload()
  await expect(notice).toHaveCount(1)
  await expect(notice).toBeVisible()
  await page.screenshot({ path: test.info().outputPath("compact-completed-reference.png") })
  await notice.screenshot({ path: test.info().outputPath("compact-completed-row.png") })
})

for (const interrupted of [false, true]) {
  test(`structured compaction failure preserves the transcript and localizes interruption ${interrupted}`, async ({
    page,
  }) => {
    const original = "Original conversation constraints remain available."
    const raw = "Compaction interrupted before the summary was saved. Original conversation history is available."
    const timeline = await setupTimeline(page, {
      messages: [
        userMessage(),
        assistantMessage([
          textPart("prt_original_compact", original),
          {
            ...textPart("prt_failed_compact", raw),
            synthetic: true,
            metadata: { compactionFailure: { reason: "auto", interrupted } },
          },
        ]),
      ],
      settings: { newLayoutDesigns: true },
      locale: "zh",
    })
    const failure = page.locator('[data-component="compact-failure"]')
    await expect(failure).toHaveText(`${interrupted ? "压缩已中断" : "压缩失败"}摘要未保存，原始对话记录仍然保留。`)
    await expect(page.getByText(raw, { exact: true })).toHaveCount(0)
    await expect(page.getByText(original, { exact: true })).toBeVisible()
    await timeline.transport.writeRaw(compactEvent("started"))
    await timeline.transport.writeRaw(compactEvent("failed", { error: "Upstream disconnected", interrupted }))
    const progress = page.locator('[data-component="compact-progress"]')
    if (interrupted) await expect(progress).toHaveCount(0)
    if (!interrupted) {
      await expect(progress).toContainText("Upstream disconnected")
      await progress.getByRole("button", { name: "关闭" }).click()
    }
    await page.reload()
    await expect(failure).toBeVisible()
    await expect(page.getByText(original, { exact: true })).toBeVisible()
    await page.screenshot({ path: test.info().outputPath("compact-failure-localized.png") })
  })
}
