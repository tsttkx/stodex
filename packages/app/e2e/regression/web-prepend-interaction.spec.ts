import { expect, test, type Locator } from "@playwright/test"
import { base64Encode } from "@stodex-ai/core/util/encode"
import {
  assistantMessage,
  directory,
  historyMessages,
  project,
  session,
  sessionID,
  shell,
  textPart,
  title,
  userMessage,
  validateTimelineMessages,
  waitForVisualSettle,
} from "../performance/timeline-stability/fixture"
import { fixture } from "../smoke/session-timeline.fixture"
import { mockStodexServer } from "../utils/mock-server"
import { expectSessionTitle } from "../utils/waits"

test("completed history pagination leaves manual tool expansion and resize anchored without new messages", async ({
  page,
}) => {
  const older = historyMessages(24)
  const toolID = "prt_after_prepend_shell"
  const output = Array.from({ length: 80 }, (_, index) => `Verified existing output line ${index + 1}`).join("\n")
  const messages = validateTimelineMessages([
    ...older,
    userMessage(),
    assistantMessage([
      shell(toolID, "completed", output),
      textPart("prt_after_prepend_final", "Existing final answer."),
    ]),
  ])
  const gate = Promise.withResolvers<void>()
  const state = { started: false, ended: false, reads: 0 }
  await mockStodexServer(page, {
    directory,
    project: project(),
    provider: fixture.provider,
    sessions: [session()],
    sessionStatus: {},
    pageMessages: (_sessionID, _limit, before) =>
      before ? { items: older.slice(0, -12) } : { items: messages.slice(-14), cursor: older.at(-12)!.info.id },
    beforeMessagesResponse: async ({ before }) => {
      if (before) await gate.promise
    },
    onMessages: ({ before, phase }) => {
      if (phase === "start") state.reads += 1
      if (!before) return
      if (phase === "start") state.started = true
      if (phase === "end") state.ended = true
    },
  })
  await page.addInitScript(() => {
    localStorage.setItem(
      "settings.v3",
      JSON.stringify({ general: { newLayoutDesigns: true, shellToolPartsExpanded: false } }),
    )
    localStorage.setItem("stodex.global.dat:language", JSON.stringify({ locale: "en" }))
  })
  await page.setViewportSize({ width: 1280, height: 800 })
  try {
    await page.goto(`/${base64Encode(directory)}/session/${sessionID}`)
    await expectSessionTitle(page, title)
    const scroller = page.locator(".scroll-view__viewport", { has: page.locator("[data-timeline-row]") })
    await expect(page.getByText("Existing final answer.", { exact: true })).toBeVisible()
    const box = await scroller.boundingBox()
    expect(box).not.toBeNull()
    if (!box) throw new Error("Timeline viewport is missing")
    await page.mouse.move(box.x + 8, box.y + box.height / 2)
    for (let attempt = 0; attempt < 40 && !state.started; attempt++) {
      await page.mouse.wheel(0, -300)
      await page.waitForTimeout(50)
    }
    await expect.poll(() => state.started).toBe(true)
    expect(state.ended).toBe(false)
    gate.resolve()
    await expect.poll(() => state.ended).toBe(true)

    // Position the real scroll viewport near its end without touching message
    // data, virtualizer options or the application's auto-follow state.
    await scroller.evaluate((element) => (element.scrollTop = element.scrollHeight - element.clientHeight - 60))
    const process = page.locator(".assistant-process-header")
    await expect(process).toBeVisible()
    await process.click()
    await process.evaluate(async (element) => {
      await Promise.all(element.parentElement!.getAnimations({ subtree: true }).map((animation) => animation.finished))
    })
    const selector = `[data-tool-part-id="${toolID}"] > .web-tool-row`
    const button = page.locator(selector)
    await expect(button).toHaveAttribute("aria-expanded", "false")
    await scroller.evaluate((element) => (element.scrollTop = element.scrollHeight - element.clientHeight - 60))
    await page.mouse.move(box.x + 8, box.y + box.height / 2)
    await page.mouse.wheel(0, -1)
    await expect.poll(() => distance(scroller)).toBeGreaterThan(10)
    await expect.poll(() => distance(scroller)).toBeLessThan(80)
    await waitForVisualSettle(page, [selector])
    const position = await top(button, scroller)
    const reads = state.reads

    await button.click()
    await expect(button).toHaveAttribute("aria-expanded", "true")
    await expect(page.locator(`[data-tool-part-id="${toolID}"] [data-slot="bash-pre"]`)).toHaveText(
      `$ echo ${toolID}\n\n${output}`,
    )
    await waitForVisualSettle(page, [selector])
    await expect.poll(async () => Math.abs((await top(button, scroller)) - position)).toBeLessThanOrEqual(1)
    await expect.poll(() => distance(scroller)).toBeGreaterThan(80)

    await button.click()
    await expect(button).toHaveAttribute("aria-expanded", "false")
    await expect(page.locator(`[data-tool-part-id="${toolID}"] [data-slot="bash-pre"]`)).toBeHidden()
    await waitForVisualSettle(page, [selector])
    await expect.poll(async () => Math.abs((await top(button, scroller)) - position)).toBeLessThanOrEqual(1)

    await page.setViewportSize({ width: 1000, height: 800 })
    await waitForVisualSettle(page, [selector])
    await expect(button).toBeVisible()
    await expect.poll(async () => Math.abs((await top(button, scroller)) - position)).toBeLessThanOrEqual(1)
    await expect.poll(() => distance(scroller)).toBeGreaterThan(10)
    await expect(page.getByText("Existing final answer.", { exact: true })).toBeVisible()
    expect(state.reads).toBe(reads)
  } finally {
    gate.resolve()
  }
})

function distance(scroller: Locator) {
  return scroller.evaluate((element) => element.scrollHeight - element.clientHeight - element.scrollTop)
}

async function top(button: Locator, scroller: Locator) {
  const rootTop = await scroller.evaluate((element) => element.getBoundingClientRect().top)
  return button.evaluate((element, rootTop) => element.getBoundingClientRect().top - rootTop, rootTop)
}
