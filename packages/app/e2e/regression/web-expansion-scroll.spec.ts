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
  reasoningPart,
  session,
  sessionID,
  status,
  textPart,
  toolPart,
  userMessage,
  type TimelineEvent,
  type TimelineMessage,
} from "../performance/timeline-stability/fixture"

test("a pending question keeps streaming and submitting preserves the historical reading position", async ({ page }, info) => {
  const transport = await installSseTransport(page, { server: fixture.serverKey })
  await page.addInitScript(() => localStorage.setItem("stodex.global.dat:language", JSON.stringify({ locale: "zh" })))
  await openConversation(page, [
    ...historyMessages(50), userMessage(), assistantMessage([textPart("prt_live", "实时进度")], { completed: false }),
  ], true)
  await transport.waitForConnection()
  const requestID = "que_stream"
  await transport.send({ directory: session().directory, payload: { type: "question.asked", id: "evt_question", properties: {
    sessionID, id: requestID, questions: [{ header: "实施范围", question: "第一版是否按推荐方案做：先支持本地数据质量诊断，再输出质量报告和修复建议？",
      options: [{label: "按推荐方案", description: "先做一个可以验证结果的版本。"}, {label: "调整范围", description: "重新定义目标用户、输入材料或交付结果。"}] }],
  } } })
  const dock = page.locator('[data-component="session-question-dock"]')
  await dock.locator('[data-custom="true"]').first().click()
  const input = dock.locator("textarea")
  await input.fill("请先做质量报告")
  const live = page.locator('[data-timeline-part-id="prt_live"]')
  for (const phase of [1, 2, 3]) {
    const note = `prt_note_${phase}`
    await transport.send(partUpdated(textPart(note, `后台消息 ${phase}`)))
    await transport.burst(Array.from({ length: 120 }, (_, index) => partDelta("prt_live", index === 119 ? ` 阶段${phase}完成` : "·")))
    await expect(page.locator(`[data-timeline-part-id="${note}"]`)).toHaveText(`后台消息 ${phase}`)
    await expect(live).toContainText(`阶段${phase}完成`)
    await expect(input).toBeFocused()
    await expect(input).toHaveValue("请先做质量报告")
  }
  await dock.screenshot({path: info.outputPath("question-dock.png")})
  const desktop = page.viewportSize()!
  await page.setViewportSize({width: 390, height: 720})
  await expect(dock.locator('[data-slot="question-footer-actions"] button').last()).toBeInViewport({ratio: 1})
  expect(await dock.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true)
  await expect(input).toHaveValue("请先做质量报告")
  await page.setViewportSize(desktop)
  const viewport = page.locator('[data-component="session-timeline"] .scroll-view__viewport')
  await viewport.hover({ position: { x: 35, y: 60 } })
  await page.mouse.wheel(0, -1400)
  await expect(live).not.toBeInViewport()
  const before = await viewport.evaluate(el => el.scrollTop)
  await page.route(`**/question/${requestID}/reply*`, async route => {
    expect(route.request().postDataJSON()).toEqual({ answers: [["请先做质量报告"]] })
    await route.fulfill({json: true})
    await transport.send({directory: session().directory, payload: {type: "question.replied", id: "evt_replied",
      properties: {sessionID, requestID, answers: [["请先做质量报告"]]}}})
  })
  await dock.locator('[data-slot="question-footer-actions"] button').last().click()
  await expect(dock).toHaveCount(0)
  await expect(live).not.toBeInViewport()
  expect(Math.abs(await viewport.evaluate(el => el.scrollTop) - before)).toBeLessThan(8)
})

test("first opening a clipped process reveals its bottom without scrolling the inner content", async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" })
  await openConversation(page, [
    ...historyMessages(8), userMessage(), assistantMessage([
      ...Array.from({length: 20}, (_, i) => toolPart(`prt_cmd_${i.toString().padStart(2, "0")}`, "bash", "completed", {command: `echo ${i}`}, {output: String(i)})),
      textPart("prt_z_answer", "下文。\n\n".repeat(90)),
    ]),
  ])
  const header = page.locator(".assistant-process-header").first()
  const viewport = page.locator('[data-component="session-timeline"] .scroll-view__viewport')
  await viewport.hover({position: {x: 8, y: 60}})
  await page.mouse.wheel(0, -400)
  await expect.poll(() => viewport.evaluate(el => el.scrollHeight - el.clientHeight - el.scrollTop)).toBeGreaterThan(100)
  await header.scrollIntoViewIfNeeded()
  await header.evaluate(el => {
    const view = el.closest<HTMLElement>(".scroll-view__viewport")!
    view.scrollTop += el.getBoundingClientRect().bottom - view.getBoundingClientRect().bottom + 55
  })
  await expect.poll(() => header.evaluate(el => Math.round(el.closest(".scroll-view__viewport")!.getBoundingClientRect().bottom - el.getBoundingClientRect().bottom))).toBeCloseTo(55, -1)
  const before = await viewport.evaluate(el => el.scrollTop)
  await header.evaluate(el => (el as HTMLButtonElement).click())
  const steps = page.locator(".assistant-process-steps").first()
  await expect.poll(() => steps.evaluate(el => el.closest(".scroll-view__viewport")!.getBoundingClientRect().bottom - el.getBoundingClientRect().bottom)).toBeGreaterThanOrEqual(0)
  expect(await viewport.evaluate(el => el.scrollTop)).toBeGreaterThan(before + 40)
  expect(await steps.evaluate(el => el.scrollTop)).toBe(0)
})

test("plain streamed reasoning stays out of the computer control status", async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem("stodex.global.dat:language", JSON.stringify({ locale: "zh" })))
  const transport = await installSseTransport<TimelineEvent>(page, { server: fixture.serverKey })
  await openConversation(page, [userMessage(), assistantMessage([], { completed: false })], true)
  await transport.waitForConnection()
  const timeline = page.locator('[data-component="session-timeline"]')
  const label = timeline.locator('[data-component="text-shimmer"]:visible')
  await expect(label).toHaveAttribute("aria-label", "思考中")
  const reasoning = reasoningPart("prt_a", "The user wants to open an application.")
  await transport.send(partUpdated(reasoning))
  await transport.send(partDelta(reasoning.id, " First find the correct window."))
  await expect(label).toHaveAttribute("aria-label", "思考中")
  await expect(timeline.getByText(/The user wants/, { exact: false })).not.toBeVisible()
  const native = toolPart("prt_b", "computer-control_list_windows", "running", {})
  await transport.send(partUpdated(native))
  const group = timeline.getByRole("button", { name: "电脑操控", exact: true })
  await expect(group).toHaveAttribute("aria-expanded", "false")
  await expect(label).toHaveAttribute("aria-label", "电脑操控")
  await transport.send(partUpdated(toolPart(native.id, native.tool, "completed", {}, { output: "[]" })))
  await transport.send(status("idle"))
  await expect(group).toHaveAttribute("aria-expanded", "false")
  await expect(timeline.getByText(/The user wants/, { exact: false })).not.toBeVisible()
})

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
