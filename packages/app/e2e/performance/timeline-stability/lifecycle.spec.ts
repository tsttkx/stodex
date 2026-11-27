import { expect, test } from "@playwright/test"
import {
  defineVisualRegions,
  mapVisualRegions,
  reportVisualStability,
  startVisualProbe,
  stopVisualProbe,
  visualPlan,
} from "../../utils/visual-stability"
import {
  assistantMessage,
  completedAssistantInfo,
  messageUpdated,
  partDelta,
  partUpdated,
  reasoningPart,
  setupTimeline,
  shell,
  status,
  textPart,
  userMessage,
  waitForVisualSettle,
} from "./fixture"

test.describe("timeline visual lifecycle stability", () => {
  test("keeps a completed turn's duration when the next busy event arrives before its prompt", async ({ page }) => {
    const first = userMessage()
    const answer = assistantMessage([textPart("prt_first_answer", "The first task is complete.")], {
      created: first.info.time.created + 6000,
    })
    const timeline = await setupTimeline(page, {
      locale: "zh",
      messages: [first, { ...answer, info: { ...answer.info, finish: "stop" } }],
      settings: { newLayoutDesigns: true },
    })
    const timingFor = (id: string) =>
      page.locator(`[data-timeline-row="UserMessage"][data-message-id="${id}"] .web-turn-timing`)
    const timing = timingFor(first.info.id)
    await expect(timing).toHaveText("已处理 7秒")
    const height = await timing.evaluate((element) => element.getBoundingClientRect().height)

    await timeline.send(status("busy"), 140)
    await expect(page.locator('[data-action="prompt-submit"]')).toHaveAttribute("data-stopping", "true")
    await expect(timing).toBeVisible()
    await expect(timing).toHaveText("已处理 7秒")
    expect(await timing.evaluate((element) => element.getBoundingClientRect().height)).toBe(height)

    const next = userMessage(undefined, { id: "msg_1002_timeline_user", created: first.info.time.created + 10_000 })
    await timeline.send(messageUpdated(next.info))
    for (const part of next.parts) await timeline.send(partUpdated(part))
    await expect(timing).toHaveText("已处理 7秒")

    const toolStep = assistantMessage([shell("prt_timing_followup_tool", "completed", "Found the file.")], {
      id: "msg_1003_timeline_assistant",
      parentID: next.info.id,
      created: next.info.time.created + 1_000,
    })
    await timeline.send(messageUpdated({ ...toolStep.info, finish: "tool-calls" }))
    for (const part of toolStep.parts) await timeline.send(partUpdated(part))
    await expect(timingFor(next.info.id)).toHaveAttribute("aria-hidden", "true")

    const final = assistantMessage([textPart("prt_second_answer", "The second task is complete.")], {
      id: "msg_1004_timeline_assistant",
      parentID: next.info.id,
      created: next.info.time.created + 3_000,
    })
    const completed = { ...final, info: { ...final.info, finish: "stop" } }
    await timeline.send(messageUpdated(completed.info))
    for (const part of completed.parts) await timeline.send(partUpdated(part))
    await expect(timingFor(next.info.id)).toHaveAttribute("aria-hidden", "true")
    timeline.persistHistory([first, answer, next, toolStep, completed], { type: "idle" })
    await timeline.send(status("idle"))
    await expect(timing).toHaveText("已处理 7秒")
    await expect(timingFor(next.info.id)).toHaveText("已处理 4秒")
  })

  test("streams empty, short, and long parallel shells to staggered completion", async ({ page }, testInfo) => {
    test.setTimeout(180_000)
    const ids = ["prt_parallel_01_empty", "prt_parallel_02_short", "prt_parallel_03_long"] as const
    const initial = ids.map((id) => shell(id, "running"))
    const followingID = "prt_parallel_04_following"
    const assistant = assistantMessage([...initial, textPart(followingID, "Following all parallel shells.")], {
      completed: false,
    })
    const timeline = await setupTimeline(page, {
      messages: [userMessage(), assistant],
      settings: { shellToolPartsExpanded: true, showReasoningSummaries: true },
      cpuRate: 4,
      eventRetry: 24,
      seedHistory: true,
    })
    await timeline.send(status("busy"), 150)
    for (const id of ids) await timeline.waitForPart(id)
    const scroller = page.locator(".scroll-view__viewport", {
      has: page.locator('[data-timeline-row="AssistantPart"]'),
    })
    await scroller.evaluate((element) => (element.scrollTop = element.scrollHeight))
    const regions = defineVisualRegions({
      prt_shell_empty: shellRegion(ids[0]),
      prt_shell_short: shellRegion(ids[1]),
      prt_shell_long: shellRegion(ids[2]),
      following: shellRegion(followingID),
    })
    await waitForVisualSettle(page, [`[data-timeline-part-id="${followingID}"]`])
    await startVisualProbe(page, regions)
    await timeline.sendAll([
      { event: partUpdated(shell(ids[0]!, "completed", "")), delay: 180 },
      { event: partUpdated(shell(ids[2]!, "running", lines(10))), delay: 70 },
      { event: partUpdated(shell(ids[1]!, "running", lines(2))), delay: 110 },
      { event: partUpdated(shell(ids[2]!, "running", lines(25))), delay: 80 },
      { event: partUpdated(shell(ids[1]!, "completed", lines(2))), delay: 260 },
      { event: partUpdated(shell(ids[2]!, "running", lines(50))), delay: 100 },
      { event: partUpdated(shell(ids[2]!, "completed", lines(50))), delay: 450 },
      { event: messageUpdated(completedAssistantInfo(assistant.info)), delay: 100 },
      { event: status("idle"), delay: 700 },
    ])
    const trace = await stopVisualProbe<keyof typeof regions>(page)
    await reportVisualStability(
      testInfo,
      "parallel-shells",
      trace,
      visualPlan(
        regions,
        [
          { type: "required", regions: ["prt_shell_empty", "prt_shell_short", "prt_shell_long", "following"] },
          { type: "unique", regions: ["prt_shell_empty", "prt_shell_short", "prt_shell_long"] },
          { type: "stable", regions: ["prt_shell_empty", "prt_shell_short", "prt_shell_long", "following"] },
          { type: "opacity", regions: "all" },
          { type: "continuity", regions: "all" },
          { type: "motion", regions: "all", maxPositionReversals: 0, maxReversals: 4 },
          { type: "label-stability", regions: "all" },
          { type: "preserve-bottom-anchor" },
          { type: "flow", regions: ["prt_shell_empty", "prt_shell_short", "prt_shell_long", "following"] },
        ],
        { perMarker: true },
      ),
    )
    await expect(page.locator(`[data-timeline-part-id="${ids[2]}"] [data-slot="bash-pre"]`)).toContainText("line 50")

    const short = page.locator(`[data-timeline-part-id="${ids[1]}"]`)
    await short.locator('[data-slot="collapsible-trigger"]').click()
    await expect(short.locator('[data-slot="collapsible-trigger"]')).toHaveAttribute("aria-expanded", "false")
    await timeline.send(partUpdated(textPart("prt_late_sibling", "A later sibling rerender.")), 250)
    await expect(short.locator('[data-slot="collapsible-trigger"]')).toHaveAttribute("aria-expanded", "false")
  })

  test("replaces thinking with streamed reasoning and text without a blank visible turn", async ({
    page,
  }, testInfo) => {
    const reasoningID = "prt_reasoning_visible"
    const textID = "prt_streamed_text"
    const reasoning = reasoningPart(reasoningID, "## Planning\n\nChecking the visible timeline.")
    const assistant = assistantMessage([], { completed: false })
    const timeline = await setupTimeline(page, {
      messages: [userMessage(), assistant],
      settings: { showReasoningSummaries: true },
      cpuRate: 4,
    })
    await timeline.send(status("busy"), 120)
    await expect(page.locator('[data-timeline-row="Thinking"]')).toBeVisible()

    const reasoningRow = `[data-timeline-part-id="${reasoningID}"], [data-timeline-row="Process"] .assistant-process-header`
    const regions = defineVisualRegions({
      thinking: { selector: '[data-timeline-row="Thinking"]' },
      reasoning: {
        selector: reasoningRow,
        closest: '[data-timeline-row="AssistantPart"], [data-timeline-row="Process"]',
      },
      text: { selector: `[data-timeline-part-id="${textID}"]`, closest: '[data-timeline-row="AssistantPart"]' },
    })
    await startVisualProbe(page, regions)
    await timeline.send(partUpdated(reasoningPart(reasoningID, "")), 100)
    await expect(page.locator(`[data-timeline-part-id="${reasoningID}"]`)).toHaveCount(0)
    await timeline.send(partUpdated(reasoning), 160)
    // Web exposes live reasoning through its process disclosure; the full part is inside it.
    await expect(page.locator(reasoningRow).first()).toContainText("Planning")
    await expect(page.locator(reasoningRow).first()).toBeVisible()
    await expect(page.locator('[data-timeline-row="Thinking"]')).toHaveCount(0)
    await timeline.send(partUpdated(textPart(textID, "Starting")), 100)
    await expect(page.locator(`[data-timeline-part-id="${textID}"]`)).toBeVisible()
    await expect(page.locator('[data-timeline-row="Thinking"]')).toHaveCount(0)
    await timeline.send(partDelta(textID, " **stable"), 90)
    await timeline.send(partDelta(textID, " output** with `code` and [a link"), 130)
    await timeline.send(partDelta(textID, "](https://example.com)."), 220)
    const final = assistantMessage([reasoning, textPart(textID, "Starting **stable output** with `code` and [a link](https://example.com).")])
    final.info = { ...completedAssistantInfo(assistant.info), finish: "stop" }
    await timeline.send(messageUpdated(final.info), 120)
    await expect(page.locator('[data-timeline-row="Thinking"]')).toHaveCount(0)
    await expect(page.locator('[data-component="session-timeline"] .web-turn-timing:visible')).toHaveCount(0)
    // An idle notification refreshes the transcript from the server's saved history.
    timeline.persistHistory([userMessage(), final], { type: "idle" })
    await timeline.send(status("idle"), 500)
    const trace = await stopVisualProbe<keyof typeof regions>(page)
    await reportVisualStability(
      testInfo,
      "reasoning-text-handoff",
      trace,
      visualPlan(regions, [
        { type: "required", regions: ["reasoning", "text"] },
        { type: "continuous-any", regions: ["thinking", "reasoning", "text"] },
        { type: "unique", regions: ["reasoning", "text"] },
        { type: "stable", regions: ["reasoning", "text"] },
        { type: "opacity", regions: "all" },
        { type: "continuity", regions: "all" },
        { type: "motion", regions: "all", maxReversals: 4 },
        { type: "label-stability", regions: "all" },
        { type: "flow", regions: ["reasoning", "text"] },
      ]),
    )
    await expect(page.locator(`[data-timeline-part-id="${textID}"]`)).toContainText("stable output")
  })
})

function lines(count: number) {
  return Array.from({ length: count }, (_, index) => `line ${index + 1}`).join("\n")
}

function shellRegion(id: string) {
  return { selector: `[data-timeline-part-id="${id}"]`, closest: '[data-timeline-row="AssistantPart"]' }
}
