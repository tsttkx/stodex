import { expect, test, type Locator, type Page } from "@playwright/test"
import { base64Encode } from "@stodex-ai/core/util/encode"
import { fixture } from "../smoke/session-timeline.fixture"
import { mockStodexServer } from "../utils/mock-server"
import { installSseTransport } from "../utils/sse-transport"
import {
  assistantMessage,
  historyMessages,
  partDelta,
  partUpdated,
  session,
  sessionID,
  status,
  textPart,
  toolPart,
  userMessage,
  type TimelineEvent,
  type TimelineMessage,
} from "../performance/timeline-stability/fixture"

test("a running read hands off to thinking after the image arrives and clears on idle", async ({ page }) => {
  const transport = await installSseTransport<TimelineEvent>(page, { server: fixture.serverKey })
  const file = { filePath: "diagram.png" }
  await openConversation(page, [
    userMessage(),
    assistantMessage([toolPart("prt_read", "read", "running", file)], { completed: false }),
  ], true)
  await transport.waitForConnection()
  const reading = page.locator('.assistant-process[data-active="true"] [data-component="text-shimmer"]')
  const thinking = page.locator('[data-slot="session-turn-thinking"]')
  await expect(reading).toBeVisible()
  await expect(thinking).toHaveCount(0)
  await transport.send(partUpdated(toolPart("prt_read", "read", "completed", file, {
    metadata: { type: "image", file: { type: "image/png", base64: "iVBORw0KGgo=" } },
  })))
  await expect(page.locator('[data-component="web-image-activity"]')).toBeVisible()
  await expect(thinking).toBeVisible()
  await transport.send(status("idle"))
  await expect(thinking).toHaveCount(0)
})

test("streaming at the tail leaves a reader on the same historical line", async ({ page }) => {
  const transport = await installSseTransport<TimelineEvent>(page, { server: fixture.serverKey })
  await openConversation(page, [
    ...historyMessages(48),
    userMessage(),
    assistantMessage([textPart("prt_stream", "Live reply")], { completed: false }),
  ], true)
  await transport.waitForConnection()
  const viewport = page.locator('[data-component="session-timeline"] .scroll-view__viewport')
  await expect(viewport.locator('[data-timeline-part-id="prt_stream"]')).toBeInViewport()
  await viewport.hover({ position: { x: 10, y: 160 } })
  for (const delta of [-480, -480, -480, 260, 260, -480, -480, -480]) {
    const before = await viewport.evaluate(el => el.scrollTop)
    await Promise.all([page.mouse.wheel(0, delta), transport.send(partDelta("prt_stream", " More live text."))])
    await expect
      .poll(async () => Math.sign((await viewport.evaluate(el => el.scrollTop)) - before))
      .toBe(Math.sign(delta))
  }
  const reading = () => viewport.evaluate((el) => {
    const rect = el.getBoundingClientRect()
    const row = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2)
      ?.closest<HTMLElement>("[data-timeline-key]")
    return row ? { key: row.dataset.timelineKey, y: Math.round(row.getBoundingClientRect().top) } : null
  })
  await expect(viewport.locator('[data-timeline-part-id="prt_stream"]')).not.toBeInViewport()
  await viewport.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))))
  const line = await reading()
  expect(line).not.toBeNull()
  for (let i = 0; i < 4; i++) {
    await transport.send(partDelta("prt_stream", "\n\nMore live text.".repeat(12)))
    expect(await reading()).toEqual(line)
  }
  await page.mouse.wheel(0, 100000)
  await expect(viewport.locator('[data-timeline-part-id="prt_stream"]')).toContainText("More live text.")
  await expect(viewport.locator('[data-timeline-row="bottom-spacer"]')).toBeInViewport()
})

for (const settled of [false, true]) {
  test(`Web detail expansion preserves its trigger ${settled ? "after" : "during"} process animation`, async ({
    page,
  }) => {
    await openConversation(page, [
      ...historyMessages(8),
      userMessage(),
      assistantMessage([
        ...Array.from({ length: 5 }, (_, index) =>
          toolPart(`prt_command_${index}`, "bash", "completed", { command: `echo ${index}` }, { output: `${index}` }),
        ),
        textPart("prt_z_answer", "Verified all five commands."),
      ]),
    ])
    const process = page.locator(".assistant-process")
    const header = process.locator(".assistant-process-header")
    await header.click({ trial: true })
    const headerTop = await top(header)
    await header.click()
    if (settled) await finishAnimations(process)
    if (settled) await expectPosition(header, headerTop)
    const trigger = process.locator('[data-tool-part-id="prt_command_3"] .web-tool-row')
    await trigger.click({ trial: true })
    const before = await top(trigger)
    await trigger.evaluate((element) =>
      element.addEventListener(
        "pointerdown",
        () => element.setAttribute("data-click-top", String(element.getBoundingClientRect().top)),
        { once: true },
      ),
    )
    await trigger.click()
    await expect(trigger).toHaveAttribute("data-click-top", /^-?\d/)
    const clicked = Number(await trigger.getAttribute("data-click-top"))
    expect(Number.isFinite(clicked)).toBe(true)
    console.log(
      JSON.stringify({
        settled,
        before,
        clicked,
        after: await top(trigger),
      }),
    )
    await expect(trigger).toHaveAttribute("aria-expanded", "true")
    await expect(process.locator('[data-tool-part-id="prt_command_3"] [data-slot="bash-pre"]')).toContainText("3")
    // Playwright may scroll or wait for layout between its trial click and the
    // actual gesture. Preserve the position the user clicked, not the earlier sample.
    await expectPosition(trigger, clicked)
    await trigger.evaluate((element) =>
      element.addEventListener(
        "keydown",
        () => element.setAttribute("data-keydown-top", String(element.getBoundingClientRect().top)),
        { once: true },
      ),
    )
    await trigger.press("Enter")
    await expect(trigger).toHaveAttribute("data-keydown-top", /^-?\d/)
    const collapsed = Number(await trigger.getAttribute("data-keydown-top"))
    expect(Number.isFinite(collapsed)).toBe(true)
    await expect(trigger).toHaveAttribute("aria-expanded", "false")
    await expectPosition(trigger, collapsed)
  })
}

test("Web expansion preserves a short conversation when its detail first overflows", async ({ page }) => {
  await openConversation(page, [
    userMessage(),
    assistantMessage([
      toolPart(
        "prt_command",
        "bash",
        "completed",
        { command: "bun test" },
        {
          output: Array.from({ length: 80 }, (_, index) => `Test ${index} passed`).join("\n"),
        },
      ),
      textPart("prt_z_answer", "All tests passed."),
    ]),
  ])
  const viewport = page.locator('[data-component="session-timeline"] .scroll-view__viewport')
  await expect.poll(() => viewport.evaluate((element) => element.scrollHeight - element.clientHeight)).toBe(0)
  const process = page.locator(".assistant-process")
  await process.locator(".assistant-process-header").click()
  await finishAnimations(process)
  const trigger = process.locator('[data-tool-part-id="prt_command"] .web-tool-row')
  const before = await top(trigger)
  await trigger.click()
  await expect(trigger).toHaveAttribute("aria-expanded", "true")
  await expect(process.locator('[data-slot="bash-pre"]')).toContainText("Test 79 passed")
  await expect
    .poll(() => viewport.evaluate((element) => element.scrollHeight - element.clientHeight))
    .toBeGreaterThan(0)
  await expectPosition(trigger, before)
})

test("Web keeps the inspected step while streaming and resumes following on return to bottom", async ({ page }) => {
  const transport = await installSseTransport<TimelineEvent>(page, { server: fixture.serverKey })
  await openConversation(
    page,
    [
      ...historyMessages(8),
      userMessage(),
      assistantMessage(
        [
          ...Array.from({ length: 5 }, (_, index) =>
            toolPart(`prt_command_${index}`, "bash", "completed", { command: `echo ${index}` }, { output: `${index}` }),
          ),
          textPart("prt_z_answer", "Streaming result."),
        ],
        { completed: false },
      ),
    ],
    true,
  )
  await transport.waitForConnection()
  const process = page.locator(".assistant-process")
  const header = process.locator(".assistant-process-header")
  await expect(header).toHaveAttribute("aria-expanded", "false")
  await header.click()
  await finishAnimations(process)
  await expect(header).toHaveAttribute("aria-expanded", "true")
  const viewport = page.locator('[data-component="session-timeline"] .scroll-view__viewport')
  await viewport.hover()
  await page.mouse.wheel(0, -120)
  await expect
    .poll(() => viewport.evaluate((element) => element.scrollHeight - element.clientHeight - element.scrollTop))
    .toBeGreaterThan(80)
  const trigger = process.locator('[data-tool-part-id="prt_command_3"] .web-tool-row')
  await trigger.click({ trial: true })
  const before = await top(trigger)
  await trigger.click()
  await expect(trigger).toHaveAttribute("aria-expanded", "true")
  await expectPosition(trigger, before)
  await transport.send(partDelta("prt_z_answer", "\n\n" + "Additional streamed paragraph.\n\n".repeat(30)))
  await expect(page.locator('[data-timeline-part-id="prt_z_answer"]')).toContainText("Additional streamed paragraph")
  await expectPosition(trigger, before)
  await trigger.press("Enter")
  await expect(trigger).toHaveAttribute("aria-expanded", "false")
  await expectPosition(trigger, before)
  // Wheel the timeline gutter. The process list has its own contained scroll area.
  await viewport.hover({ position: { x: 8, y: 120 } })
  await page.mouse.wheel(0, 10000)
  await expect
    .poll(() => viewport.evaluate((element) => element.scrollHeight - element.clientHeight - element.scrollTop))
    .toBeLessThan(2)
  await transport.send(partDelta("prt_z_answer", "\n\n" + "Following resumed.\n\n".repeat(8)))
  await expect(page.locator('[data-timeline-part-id="prt_z_answer"]')).toContainText("Following resumed")
  await expect
    .poll(() => viewport.evaluate((element) => element.scrollHeight - element.clientHeight - element.scrollTop))
    .toBeLessThan(2)
})

test("Web detail inspection ignores a pending browser scroll at the bottom", async ({ page }) => {
  await openConversation(page, [
    userMessage(),
    assistantMessage([
      ...Array.from({ length: 5 }, (_, index) =>
        toolPart(`prt_command_${index}`, "bash", "completed", { command: `echo ${index}` }, { output: `${index}` }),
      ),
      textPart("prt_answer", "Long preceding answer.\n\n".repeat(60)),
    ]),
  ])
  const process = page.locator(".assistant-process")
  await process.locator(".assistant-process-header").click()
  await finishAnimations(process)
  const trigger = process.locator('[data-tool-part-id="prt_command_3"] .web-tool-row')
  const before = await trigger.evaluate((element) => {
    if (!(element instanceof HTMLElement)) throw new Error("Expected an interactive tool row")
    const viewport = element
      .closest('[data-component="session-timeline"]')!
      .querySelector<HTMLElement>(".scroll-view__viewport")!
    // Queue a native scroll event before the click, like the browser's focus scroll when a row is initially obscured.
    viewport.scrollTop = viewport.scrollHeight
    const top = element.getBoundingClientRect().top
    element.click()
    return top
  })
  await expect(trigger).toHaveAttribute("aria-expanded", "true")
  await expectPosition(trigger, before)
})

async function openConversation(page: Page, messages: TimelineMessage[], working = false) {
  await page.setViewportSize({ width: 1280, height: 600 })
  await mockStodexServer(page, {
    sessions: [session()],
    directory: session().directory,
    project: fixture.project,
    provider: fixture.provider,
    pageMessages: () => ({ items: messages }),
    sessionStatus: { [sessionID]: { type: working ? "busy" : "idle" } },
  })
  await page.addInitScript(() =>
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
    ),
  )
  await page.goto(`/server/${base64Encode(fixture.serverKey)}/session/${sessionID}`)
  await expect(page.locator('[data-component="session-timeline"]')).toBeVisible()
}

async function top(locator: Locator) {
  return locator.evaluate((element) => element.getBoundingClientRect().top)
}

async function expectPosition(locator: Locator, before: number) {
  const offsets = await locator.evaluate(async (element, before) => {
    const offsets: { offset: number; top: number; scrollTop?: number; height?: number; animations: unknown[] }[] = []
    for (let frame = 0; frame < 8; frame++) {
      await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()))
      const viewport = element.closest(".scroll-view__viewport")
      offsets.push({
        offset: Math.abs(element.getBoundingClientRect().top - before),
        top: element.getBoundingClientRect().top,
        scrollTop: viewport?.scrollTop,
        height: viewport?.scrollHeight,
        animations:
          element
            .closest(".assistant-process")
            ?.getAnimations({ subtree: true })
            .map((animation) => ({ time: animation.currentTime, state: animation.playState })) ?? [],
      })
    }
    return offsets
  }, before)
  if (offsets.some((sample) => sample.offset >= 2)) console.log(JSON.stringify({ before, offsets }))
  expect(Math.max(...offsets.map((sample) => sample.offset))).toBeLessThan(2)
}

async function finishAnimations(locator: Locator) {
  await locator.evaluate(async (element) => {
    await Promise.all(
      element.getAnimations({ subtree: true }).map((animation) => animation.finished.catch(() => undefined)),
    )
  })
}
