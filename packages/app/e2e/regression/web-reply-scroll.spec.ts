import { expect, test, type Page } from "@playwright/test"
import { writeFile } from "node:fs/promises"
import { fixture } from "../smoke/session-timeline.fixture"
import { mockStodexServer } from "../utils/mock-server"
import {
  assistantMessage,
  historyMessages,
  messageUpdated,
  partDelta,
  partUpdated,
  setupTimeline,
  session,
  sessionID,
  status,
  textPart,
  userMessage,
} from "../performance/timeline-stability/fixture"

test("a new prompt in a long conversation moves only enough to reveal the new content", async ({ page }, info) => {
  const messages = historyMessages(150)
  const timeline = await setupTimeline(page, { messages, settings: { newLayoutDesigns: true } })
  const sessionStatus = { [sessionID]: { type: "busy" } }
  await mockStodexServer(page, {
    sessions: [session()],
    directory: session().directory,
    project: fixture.project,
    provider: fixture.provider,
    pageMessages: () => ({ items: messages }),
    sessionStatus,
  })
  const viewport = page.locator('[data-component="session-timeline"] .scroll-view__viewport')
  await expect(viewport.locator('[data-timeline-row="bottom-spacer"]')).toBeInViewport()
  await timeline.settle(10)
  const before = await viewport.evaluate((el) => el.scrollTop)
  const prompt = userMessage()
  messages.push(prompt)
  await timeline.send(messageUpdated(prompt.info), 32)
  for (const part of prompt.parts) await timeline.send(partUpdated(part), 32)
  await timeline.send(status("busy"))
  const request = viewport.locator(`[data-timeline-row="UserMessage"][data-message-id="${prompt.info.id}"]`)
  await expect(request).toBeInViewport()
  await timeline.settle(5)
  const movement = (await viewport.evaluate((el) => el.scrollTop)) - before
  expect(movement).toBeGreaterThanOrEqual(0)
  expect(movement).toBeLessThan((await viewport.evaluate((el) => el.clientHeight)) / 2)
  const reply = assistantMessage([textPart("prt_reply_focus", "The new reply starts here.")], { completed: false })
  messages.push(reply)
  await timeline.send(messageUpdated(reply.info))
  for (const part of reply.parts) await timeline.send(partUpdated(part))
  const paragraph = viewport.getByText("The new reply starts here.", { exact: true })
  await expect(paragraph).toBeInViewport()
  const timing = request.locator(".web-turn-timing")
  await expect(timing).toBeHidden()
  const timingHeight = await timing.evaluate((el) => el.getBoundingClientRect().height)
  const y = (await paragraph.boundingBox())!.y
  for (let i = 0; i < 5; i++) {
    const delta = `\n\nReply paragraph ${i}.`
    if (reply.parts[0].type === "text") reply.parts[0].text += delta
    await timeline.send(partDelta("prt_reply_focus", delta, reply.info.id), 32)
  }
  await timeline.settle(5)
  expect((await paragraph.boundingBox())!.y).toBeLessThanOrEqual(y + 2)
  await expect(paragraph).toBeInViewport()
  await viewport.hover()
  await page.mouse.wheel(0, -700)
  await expect
    .poll(() => viewport.evaluate((el) => el.scrollHeight - el.clientHeight - el.scrollTop))
    .toBeGreaterThan(500)
  const anchor = await viewport.evaluate((root) => {
    const top = root.getBoundingClientRect().top
    const row = [...root.querySelectorAll<HTMLElement>("[data-timeline-key]")].find((el) => {
      const bounds = el.getBoundingClientRect()
      return bounds.top < top + 120 && bounds.bottom > top + 120
    })!
    return { key: row.dataset.timelineKey!, y: row.getBoundingClientRect().top }
  })
  const delta = "\n\nThe response continues while the reader looks at history."
  if (reply.parts[0].type === "text") reply.parts[0].text += delta
  await timeline.send(partDelta("prt_reply_focus", delta, reply.info.id), 32)
  await timeline.settle(5)
  const reading = viewport.locator(`[data-timeline-key="${anchor.key}"]`)
  expect(Math.abs((await reading.boundingBox())!.y - anchor.y)).toBeLessThan(2)
  await page.getByRole("button", { name: "Jump to latest", exact: true }).click()
  await timeline.settle(5)
  await expect(paragraph).toBeInViewport()
  const latestY = (await paragraph.boundingBox())!.y
  const completion = [
    await viewport.evaluate((el) => ({
      scroll: el.scrollTop,
      height: el.scrollHeight,
      rows: [...el.querySelectorAll<HTMLElement>("[data-timeline-row]")].slice(-5).map((row) => ({
        type: row.dataset.timelineRow,
        y: row.getBoundingClientRect().top,
        height: row.getBoundingClientRect().height,
      })),
    })),
  ]
  reply.info.time.completed = reply.info.time.created + 15_000
  await timeline.send(messageUpdated(reply.info))
  sessionStatus[sessionID] = { type: "idle" }
  await timeline.send(status("idle"))
  await timeline.settle(5)
  completion.push(
    await viewport.evaluate((el) => ({
      scroll: el.scrollTop,
      height: el.scrollHeight,
      rows: [...el.querySelectorAll<HTMLElement>("[data-timeline-row]")].slice(-5).map((row) => ({
        type: row.dataset.timelineRow,
        y: row.getBoundingClientRect().top,
        height: row.getBoundingClientRect().height,
      })),
    })),
  )
  await info.attach("completion-geometry", { body: JSON.stringify(completion), contentType: "application/json" })
  expect(Math.abs((await paragraph.boundingBox())!.y - latestY), JSON.stringify(completion)).toBeLessThan(2)
  await expect(timing).toBeVisible()
  expect(await timing.evaluate((el) => el.getBoundingClientRect().height)).toBeCloseTo(timingHeight, 0)
  await page.screenshot({ path: info.outputPath("new-reply-space.png") })
  await page.getByRole("button", { name: "Usage", exact: true }).click()
  await page.getByRole("button", { name: "Back to chat", exact: true }).click()
  await expect(paragraph).toBeInViewport()
  await timeline.settle(5)
  expect(Math.abs((await paragraph.boundingBox())!.y - latestY)).toBeLessThan(2)
})

for (const updates of ["text", "blocks"] as const)
  test(`appending streamed ${updates} never bounces already visible text down before following it up`, async ({
    page,
  }, info) => {
    const part = textPart("prt_reply_stability_00", "Stable paragraph at the start of the streamed reply.")
    const timeline = await setupTimeline(page, {
      messages: [...historyMessages(150), userMessage(), assistantMessage([part], { completed: false })],
      settings: { newLayoutDesigns: true },
      cpuRate: 4,
    })
    const paragraph = page.getByText(part.text, { exact: true })
    await expect(paragraph).toBeInViewport()
    await timeline.settle(5)
    const probe = await paragraph.evaluateHandle((el) => {
      const positions: number[] = []
      let frame = 0
      const sample = () => {
        positions.push(el.getBoundingClientRect().top)
        frame = requestAnimationFrame(sample)
      }
      frame = requestAnimationFrame(sample)
      return () => {
        cancelAnimationFrame(frame)
        return positions
      }
    })
    for (let i = 0; i < 14; i++) {
      const text = `Streaming paragraph ${i}. ${"More streamed text. ".repeat(3)}`
      await timeline.send(
        updates === "text"
          ? partDelta(part.id, `\n\n${text}`)
          : partUpdated(textPart(`prt_reply_stability_${String(i + 1).padStart(2, "0")}`, text)),
        40,
      )
    }
    await timeline.settle(8)
    const positions = await probe.evaluate((stop) => stop())
    const reversals = positions
      .slice(1)
      .flatMap((value, index) => (value > positions[index]! + 1 ? [{ from: positions[index], to: value }] : []))
    await info.attach("stream-positions", {
      body: JSON.stringify({ positions, reversals }),
      contentType: "application/json",
    })
    await writeFile(info.outputPath("stream-positions.json"), JSON.stringify({ positions, reversals }))
    expect(reversals).toEqual([])
  })

test("a new queued prompt preserves the historical reader and leaves room when they return to latest", async ({
  page,
}) => {
  const state = await completedReply(page)
  await state.viewport.hover({ position: { x: 12, y: 120 } })
  const previous = await state.viewport.evaluate((el) => el.scrollTop)
  await page.mouse.wheel(0, -80)
  await expect.poll(() => state.viewport.evaluate((el) => el.scrollTop)).toBeLessThan(previous - 40)
  await state.timeline.settle(10)
  const before = (await state.paragraph.boundingBox())!.y
  const probe = await state.paragraph.evaluateHandle((el) => {
    const positions: number[] = []
    let frame = 0
    const sample = () => {
      positions.push(el.getBoundingClientRect().top)
      frame = requestAnimationFrame(sample)
    }
    frame = requestAnimationFrame(sample)
    return () => {
      cancelAnimationFrame(frame)
      return positions
    }
  })
  const prompt = userMessage(undefined, { id: "msg_2000_queued", created: 1700000020000 })
  state.messages.push(prompt)
  state.sessionStatus[sessionID] = { type: "busy" }
  await state.timeline.send(messageUpdated(prompt.info), 32)
  for (const part of prompt.parts) await state.timeline.send(partUpdated(part), 32)
  await state.timeline.send(status("busy"))
  await state.timeline.settle(10)
  const positions = await probe.evaluate((stop) => stop())
  expect(Math.max(...positions.map((y) => Math.abs(y - before))), JSON.stringify(positions)).toBeLessThan(2)
  expect(Math.abs((await state.paragraph.boundingBox())!.y - before)).toBeLessThan(2)
  await page.mouse.wheel(0, -400)
  await expect
    .poll(() => state.viewport.evaluate((el) => el.scrollHeight - el.clientHeight - el.scrollTop))
    .toBeGreaterThan(300)
  await page.getByRole("button", { name: "Jump to latest", exact: true }).click()
  await expect(
    state.viewport.locator(`[data-timeline-row="UserMessage"][data-message-id="${prompt.info.id}"]`),
  ).toBeInViewport()
})

for (const action of ["command", "message action"] as const) {
  test(`undo releases the removed reply space and redo restores history through ${action}`, async ({ page }, info) => {
    const state = await completedReply(page)
    await page.route(/\/api\/session\/[^/]+\/interrupt(?:\?.*)?$/, (route) =>
      route.fulfill({ json: { cancelled: [] } }),
    )
    await page.route(/\/api\/session\/[^/]+\/revert\/(stage|clear)(?:\?.*)?$/, async (route) => {
      if (new URL(route.request().url()).pathname.endsWith("/clear")) {
        state.current.revert = undefined
        return route.fulfill({ status: 204 })
      }
      expect(route.request().postDataJSON().messageID).toBe(state.prompt.info.id)
      state.current.revert = {
        messageID: state.prompt.info.id,
        boundary: "before",
        revision: "reply-space-revert",
        messageIDs: [state.prompt.info.id, state.reply.info.id],
        restoreFiles: true,
        files: [],
      }
      await route.fulfill({ json: { data: state.current.revert } })
    })
    const editor = page.locator('[data-component="prompt-input"]')
    const staged = page.waitForResponse((response) => /\/revert\/stage(?:\?.*)?$/.test(response.url()) && response.ok())
    if (action === "command") {
      await editor.fill("/undo")
      await editor.press("Enter")
    }
    if (action === "message action") {
      const prompt = state.viewport.locator(
        `[data-timeline-row="UserMessage"][data-message-id="${state.prompt.info.id}"]`,
      )
      await prompt.locator('[data-component="user-message"]').hover()
      await prompt.getByRole("button", { name: "Revert message", exact: true }).click()
    }
    await (await staged).finished()
    await state.timeline.settle(3)
    await expect(state.paragraph).toHaveCount(0)
    const tail = state.viewport.locator('[data-timeline-row="bottom-spacer"]')
    await expect.poll(() => tail.evaluate((el) => el.getBoundingClientRect().height)).toBeLessThan(60)
    await page.screenshot({ path: info.outputPath("undo-reply-space.png") })
    if (action === "message action") await expect(editor).toContainText("Build the timeline stability matrix.")
    await editor.press("ControlOrMeta+a")
    await page.keyboard.insertText("/redo")
    await expect(editor).toHaveText("/redo")
    await editor.press("Enter")
    await expect(state.paragraph).toBeVisible()
    await state.timeline.settle(8)
    await expect.poll(() => tail.evaluate((el) => el.getBoundingClientRect().height)).toBeLessThan(60)
  })
}

test("a rejected undo keeps the existing reply position and space", async ({ page }) => {
  const state = await completedReply(page)
  const gate = Promise.withResolvers<void>()
  await page.route(/\/api\/session\/[^/]+\/interrupt(?:\?.*)?$/, (route) => route.fulfill({ json: { cancelled: [] } }))
  await page.route(/\/api\/session\/[^/]+\/revert\/stage(?:\?.*)?$/, async (route) => {
    await gate.promise
    await route.fulfill({ status: 409, json: { name: "RevertConflict", message: "History changed before rewind" } })
  })
  const tail = state.viewport.locator('[data-timeline-row="bottom-spacer"]')
  const size = await tail.evaluate((el) => el.getBoundingClientRect().height)
  const y = (await state.paragraph.boundingBox())!.y
  try {
    const prompt = state.viewport.locator(
      `[data-timeline-row="UserMessage"][data-message-id="${state.prompt.info.id}"]`,
    )
    await prompt.locator('[data-component="user-message"]').hover()
    await prompt.getByRole("button", { name: "Revert message", exact: true }).click()
    await expect(state.paragraph).toHaveCount(0)
    gate.resolve()
    await expect(state.paragraph).toBeVisible()
    await state.timeline.settle(10)
    expect(Math.abs((await tail.evaluate((el) => el.getBoundingClientRect().height)) - size)).toBeLessThan(2)
    expect(Math.abs((await state.paragraph.boundingBox())!.y - y)).toBeLessThan(2)
  } finally {
    gate.resolve()
  }
})

async function completedReply(page: Page) {
  const messages = historyMessages(40)
  const timeline = await setupTimeline(page, { messages, settings: { newLayoutDesigns: true } })
  const current = session()
  const sessionStatus = { [sessionID]: { type: "busy" } }
  await mockStodexServer(page, {
    sessions: [current],
    directory: current.directory,
    project: fixture.project,
    provider: fixture.provider,
    pageMessages: () => ({ items: messages }),
    sessionStatus,
  })
  const viewport = page.locator('[data-component="session-timeline"] .scroll-view__viewport')
  await expect(viewport.locator('[data-timeline-row="bottom-spacer"]')).toBeInViewport()
  await timeline.settle(10)
  const prompt = userMessage()
  messages.push(prompt)
  await timeline.send(messageUpdated(prompt.info), 32)
  for (const part of prompt.parts) await timeline.send(partUpdated(part), 32)
  const reply = assistantMessage([textPart("prt_short_reply", "The short reply stays in place.")])
  messages.push(reply)
  await timeline.send(messageUpdated(reply.info))
  for (const part of reply.parts) await timeline.send(partUpdated(part))
  sessionStatus[sessionID] = { type: "idle" }
  await timeline.send(status("idle"))
  const paragraph = viewport.getByText("The short reply stays in place.", { exact: true })
  await expect(paragraph).toBeInViewport()
  await expect
    .poll(() =>
      viewport.locator('[data-timeline-row="bottom-spacer"]').evaluate((el) => el.getBoundingClientRect().height),
    )
    .toBeLessThan(60)
  await timeline.settle(8)
  return { current, messages, timeline, viewport, prompt, reply, paragraph, sessionStatus }
}

test("a short conversation keeps its position when the new prompt already fits", async ({ page }) => {
  const messages = historyMessages(1)
  const timeline = await setupTimeline(page, {
    messages,
    settings: { newLayoutDesigns: true },
    viewport: { width: 1280, height: 1000 },
  })
  const viewport = page.locator('[data-component="session-timeline"] .scroll-view__viewport')
  await timeline.settle(10)
  expect(await viewport.evaluate((el) => el.scrollHeight - el.clientHeight)).toBeLessThanOrEqual(1)
  const before = await viewport.evaluate((el) => el.scrollTop)
  const prompt = userMessage()
  messages.push(prompt)
  await timeline.send(messageUpdated(prompt.info), 32)
  for (const part of prompt.parts) await timeline.send(partUpdated(part), 32)
  await timeline.send(status("busy"))
  await timeline.settle(10)
  await expect(
    viewport.locator(`[data-timeline-row="UserMessage"][data-message-id="${prompt.info.id}"]`),
  ).toBeInViewport()
  expect(await viewport.evaluate((el) => el.scrollTop)).toBeCloseTo(before, 0)
})
