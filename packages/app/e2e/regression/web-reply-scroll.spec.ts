import { expect, test } from "@playwright/test"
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

test("a new prompt in a long conversation leaves room for the reply without moving while it grows", async ({
  page,
}, info) => {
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
  const prompt = userMessage()
  messages.push(prompt)
  await timeline.send(messageUpdated(prompt.info), 32)
  for (const part of prompt.parts) await timeline.send(partUpdated(part), 32)
  await timeline.send(status("busy"))
  const request = viewport.locator(`[data-timeline-row="UserMessage"][data-message-id="${prompt.info.id}"]`)
  const offset = () =>
    viewport.evaluate((root, id) => {
      const row = root.querySelector(`[data-timeline-row="UserMessage"][data-message-id="${id}"]`)
      return row ? row.getBoundingClientRect().top - root.getBoundingClientRect().top : Infinity
    }, prompt.info.id)
  await expect.poll(offset).toBeLessThan(64)
  expect(await offset()).toBeGreaterThanOrEqual(16)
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
  expect(Math.abs((await paragraph.boundingBox())!.y - y)).toBeLessThan(2)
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
  expect(Math.abs((await paragraph.boundingBox())!.y - y)).toBeLessThan(2)
  reply.info.time.completed = reply.info.time.created + 15_000
  await timeline.send(messageUpdated(reply.info))
  sessionStatus[sessionID] = { type: "idle" }
  await timeline.send(status("idle"))
  await timeline.settle(5)
  expect(Math.abs((await paragraph.boundingBox())!.y - y)).toBeLessThan(2)
  await expect(timing).toBeVisible()
  expect(await timing.evaluate((el) => el.getBoundingClientRect().height)).toBeCloseTo(timingHeight, 0)
  await page.screenshot({ path: info.outputPath("new-reply-space.png") })
  await page.getByRole("button", { name: "Usage", exact: true }).click()
  await page.getByRole("button", { name: "Back to chat", exact: true }).click()
  await expect(paragraph).toBeInViewport()
  await timeline.settle(5)
  expect(Math.abs((await paragraph.boundingBox())!.y - y)).toBeLessThan(2)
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
