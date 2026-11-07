import { expect, test, type Page } from "@playwright/test"
import { base64Encode } from "@stodex-ai/core/util/encode"
import type { SessionMessage } from "@stodex-ai/sdk/v2"
import { fixture } from "../smoke/session-timeline.fixture"
import { mockStodexServer } from "../utils/mock-server"
import { installSseTransport } from "../utils/sse-transport"
import {
  assistantMessage,
  messageUpdated,
  partDelta,
  partUpdated,
  reasoningPart,
  session,
  sessionID,
  status,
  textPart,
  userID,
  userMessage,
  userText,
  type TimelineEvent,
  type TimelineMessage,
} from "../performance/timeline-stability/fixture"

for (const width of [1280, 390]) {
  test(`automatic workflow notifications keep one reply identity through native streaming and reload at ${width}px`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height: 1200 })
    const transport = await installSseTransport<unknown>(page, { server: fixture.serverKey })
    const notices = [
      "msg_workflow_notification_msg_1100_avatar_saved",
      "msg_workflow_notification_msg_1200_avatar_live",
    ]
    const notificationText =
      "<task-notification><task-id>audit</task-id><status>completed</status><summary>Audit phase complete</summary></task-notification>"
    const model = { providerID: "stodex", id: "claude-opus-4-6" }
    const messages: SessionMessage[] = [
      { id: "msg_1000_avatar_request", type: "user", text: "Review the audit evidence", time: { created: 1 } },
      {
        id: "msg_1001_avatar_first",
        type: "assistant",
        agent: "general",
        model,
        time: { created: 2, completed: 3 },
        content: [{ id: "txt-0", type: "text", text: "Initial audit review." }],
        finish: "stop",
      },
      {
        id: notices[0],
        type: "user",
        text: notificationText,
        time: { created: 4 },
        metadata: { taskNotification: true, workflowNotification: true, origin: { kind: "task-notification" } },
      },
      {
        id: "msg_1002_avatar_followup",
        type: "assistant",
        agent: "general",
        model,
        time: { created: 5, completed: 6 },
        content: [{ id: "txt-0", type: "text", text: "Reviewing the completed phase." }],
        finish: "stop",
      },
    ]
    const statusBySession = { [sessionID]: { type: "idle" } }
    await mockStodexServer(page, {
      sessions: [session()],
      directory: session().directory,
      project: fixture.project,
      provider: fixture.provider,
      pageMessages: () => ({ items: [] }),
      sessionStatus: statusBySession,
    })
    const held = { current: false }
    const gate = Promise.withResolvers<void>()
    await page.route(
      (url) => url.pathname === `/api/session/${sessionID}/message`,
      async (route) => {
        if (held.current) await gate.promise
        await route.fulfill({ json: { data: [...messages].reverse(), cursor: {} } })
      },
    )
    await page.addInitScript(() =>
      localStorage.setItem(
        "settings.v3",
        JSON.stringify({ general: { newLayoutDesigns: true, showReasoningSummaries: true } }),
      ),
    )
    let sequence = 0
    const send = (type: string, properties: unknown) =>
      transport.send({ directory: session().directory, payload: { id: `evt_avatar_${++sequence}`, type, properties } })
    try {
      await page.goto(`/server/${base64Encode(fixture.serverKey)}/session/${sessionID}`)
      await transport.waitForConnection()
      const timeline = page.locator('[data-component="session-timeline"]')
      const avatars = timeline.locator('[data-component="assistant-avatar"]')
      await expect(timeline).toContainText("Reviewing the completed phase.")
      await expect(timeline.locator('[data-timeline-row="UserMessage"]')).toHaveCount(1)
      await expect(avatars).toHaveCount(0)

      const notification: SessionMessage = {
        id: notices[1],
        type: "user",
        text: notificationText,
        time: { created: 7 },
        metadata: { taskNotification: true, workflowNotification: true, origin: { kind: "task-notification" } },
      }
      messages.push(notification)
      held.current = true
      await send("session.next.prompted", {
        sessionID,
        messageID: notification.id,
        timestamp: 7,
        prompt: { text: notification.text },
        delivery: "steer",
        metadata: notification.metadata,
      })
      await expect(timeline.locator('[data-timeline-row="UserMessage"]')).toHaveCount(1)
      const replyID = "msg_1003_avatar_stream"
      await send("session.next.step.started", {
        sessionID,
        assistantMessageID: replyID,
        timestamp: 8,
        agent: "general",
        model,
      })
      await send("session.next.reasoning.delta", {
        sessionID,
        assistantMessageID: replyID,
        reasoningID: "reasoning-0",
        timestamp: 9,
        delta: "Checking the phase result.",
        offset: 0,
      })
      await expect(timeline.locator(`[data-message-id="${notification.id}"] .assistant-process-header`)).toBeVisible()
      await expect(avatars).toHaveCount(0)
      await send("session.next.text.delta", {
        sessionID,
        assistantMessageID: replyID,
        textID: "txt-0",
        timestamp: 10,
        delta: "Final audit ",
        offset: 0,
      })
      await expect(timeline).toContainText("Final audit")
      await expect(timeline).not.toContainText("Final audit evidence.")
      for (const [offset, delta] of [[0, "Final audit "], [12, "evidence."]] as const) {
        await send("session.next.text.delta", {
          sessionID, assistantMessageID: replyID, textID: "txt-0", timestamp: 10, offset, delta,
        })
      }
      await expect(timeline).toContainText("Final audit evidence.")
      await expect(timeline).not.toContainText("Final audit Final audit")
      await expect(avatars).toHaveCount(0)
      await send("session.next.reasoning.ended", {
        sessionID,
        assistantMessageID: replyID,
        reasoningID: "reasoning-0",
        timestamp: 11,
        text: "Checking the phase result.",
      })
      await send("session.next.text.ended", {
        sessionID,
        assistantMessageID: replyID,
        textID: "txt-0",
        timestamp: 12,
        text: "Final audit evidence.",
      })
      messages.push({
        id: replyID,
        type: "assistant",
        agent: "general",
        model,
        time: { created: 8, completed: 13 },
        finish: "stop",
        content: [
          {
            id: "reasoning-0",
            type: "reasoning",
            text: "Checking the phase result.",
            time: { created: 9, completed: 11 },
          },
          { id: "txt-0", type: "text", text: "Final audit evidence." },
        ],
      })
      held.current = false
      gate.resolve()
      await send("session.next.step.ended", {
        sessionID,
        assistantMessageID: replyID,
        timestamp: 13,
        finish: "stop",
        cost: 0,
        tokens: { input: 1, output: 1, reasoning: 0, cache: { read: 0, write: 0 } },
      })
      await send("session.status", { sessionID, status: { type: "idle" } })
      await expect(avatars).toHaveCount(0)
      await page.reload()
      await expect(timeline).toContainText("Final audit evidence.")
      await expect(avatars).toHaveCount(0)
      await expect(timeline.locator('[data-timeline-row="UserMessage"]')).toHaveCount(1)

      messages.push(
        { id: "msg_2000_avatar_next_request", type: "user", text: "Start a separate review", time: { created: 14 } },
        {
          id: "msg_2001_avatar_next_answer",
          type: "assistant",
          agent: "general",
          model,
          time: { created: 15, completed: 16 },
          finish: "stop",
          content: [{ id: "txt-0", type: "text", text: "Separate review response." }],
        },
      )
      await page.reload()
      await expect(timeline).toContainText("Separate review response.")
      await expect(avatars).toHaveCount(0)
      await expect(avatars.filter({ has: page.getByRole("img", { name: "Stodex", exact: true }) })).toHaveCount(0)
      await expect(
        timeline.locator('[data-component="assistant-avatar"][data-user-message-id="msg_2000_avatar_next_request"]'),
      ).toHaveCount(0)
    } finally {
      held.current = false
      gate.resolve()
    }
  })
}

test("pasted task XML and incomplete notification envelopes retain separate real-user reply identities", async ({
  page,
}) => {
  const inputs = [
    {
      id: "msg_3000_pasted_xml",
      text: "<task-notification><task-id>example</task-id><status>completed</status><summary>Explain this XML</summary></task-notification>",
    },
    { id: "msg_task_notification_incomplete", text: "<task-notification><task-id>incomplete</task-id>" },
  ]
  await open(
    page,
    inputs.flatMap((input, index) => [
      userMessage([userText(input.text)], { id: input.id, created: 1700000000000 + index * 10000 }),
      assistantMessage([textPart(`prt_avatar_xml_${index}`, `Independent response ${index + 1}.`)], {
        id: `msg_300${index}_xml_reply`,
        parentID: input.id,
        created: 1700000001000 + index * 10000,
      }),
    ]),
  )
  const timeline = page.locator('[data-component="session-timeline"]')
  await expect(timeline.locator('[data-component="assistant-avatar"]')).toHaveCount(0)
  await expect(timeline.locator('[data-component="web-task-notification"]')).toHaveCount(0)
  for (const input of inputs) {
    await expect(
      timeline.locator(
        `[data-timeline-row="UserMessage"][data-message-id="${input.id}"] [data-slot="user-message-text"]`,
      ),
    ).toHaveText(input.text)
    await expect(
      timeline.locator(`[data-component="assistant-avatar"][data-user-message-id="${input.id}"]`),
    ).toHaveCount(0)
  }
  await page.reload()
  await expect(timeline.locator('[data-component="assistant-avatar"]')).toHaveCount(0)
  await expect(timeline).toContainText("Independent response 2.")
})

async function open(page: Page, messages: TimelineMessage[], busy = false) {
  const transport = await installSseTransport<TimelineEvent>(page, { server: fixture.serverKey })
  const sessionStatus = { [sessionID]: { type: busy ? "busy" : "idle" } }
  await mockStodexServer(page, {
    sessions: [session()],
    directory: session().directory,
    project: fixture.project,
    provider: fixture.provider,
    pageMessages: () => ({ items: messages }),
    sessionStatus,
  })
  await page.addInitScript(() =>
    localStorage.setItem(
      "settings.v3",
      JSON.stringify({ general: { newLayoutDesigns: true, showReasoningSummaries: true } }),
    ),
  )
  await page.goto(`/server/${base64Encode(fixture.serverKey)}/session/${sessionID}`)
  await transport.waitForConnection()
  return {
    transport,
    idle: () => {
      sessionStatus[sessionID] = { type: "idle" }
    },
  }
}

async function expectMessageGeometry(page: Page) {
  const timeline = page.locator('[data-component="session-timeline"]')
  await expect(timeline.locator('[data-component="assistant-avatar"]')).toHaveCount(0)
  const row = timeline.locator('[data-timeline-row="AssistantPart"]').first()
  await row.scrollIntoViewIfNeeded()
  const bounds = await row.evaluate((element) => {
    const content = element.querySelector<HTMLElement>('[data-slot="session-turn-message-container"]')!
    const composer = document.querySelector<HTMLElement>('[data-component="session-prompt-dock"] > div')!
    const box = content.getBoundingClientRect()
    const dock = composer.getBoundingClientRect()
    return {
      left: box.left + parseFloat(getComputedStyle(content).paddingLeft),
      right: box.right,
      composerLeft: dock.left + parseFloat(getComputedStyle(composer).paddingLeft),
      viewport: innerWidth,
    }
  })
  expect(bounds.left).toBeGreaterThanOrEqual(0)
  expect(bounds.right).toBeLessThanOrEqual(bounds.viewport)
  expect(Math.abs(bounds.left - bounds.composerLeft)).toBeLessThanOrEqual(4)
}

for (const width of [1280, 390]) {
  test(`Stodex assistant identities survive multi-turn expansion and refresh at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 })
    const next = userMessage(undefined, { id: "msg_2000_avatar_user", created: 1700000020000 })
    await open(page, [
      userMessage(),
      assistantMessage([
        {
          ...reasoningPart("prt_avatar_01_reason", "Inspect the actual response."),
          time: { start: 1700000001000, end: 1700000002000 },
        },
        textPart("prt_avatar_02_answer", "First verified reply."),
      ]),
      next,
      assistantMessage([textPart("prt_avatar_second", "Second verified reply.")], {
        id: "msg_2001_avatar_assistant",
        parentID: next.info.id,
        created: 1700000021000,
      }),
    ])
    const timeline = page.locator('[data-component="session-timeline"]')
    const avatars = timeline.locator('[data-component="assistant-avatar"]')
    await expect(avatars).toHaveCount(0)
    await expect(avatars.getByRole("img", { name: "Stodex", exact: true })).toHaveCount(0)
    await expect(timeline.locator('[data-timeline-row="UserMessage"] [data-component="assistant-avatar"]')).toHaveCount(
      0,
    )
    const process = timeline.locator(".assistant-process-header")
    await process.click()
    await expect(process).toHaveAttribute("aria-expanded", "true")
    await expect(avatars).toHaveCount(0)
    await process.click()
    await expect(process).toHaveAttribute("aria-expanded", "false")
    expect(await timeline.evaluate((element) => element.scrollWidth <= element.clientWidth + 1)).toBe(true)
    await expectMessageGeometry(page)
    await page.reload()
    await expect(avatars).toHaveCount(0)
    await expect(avatars.getByRole("img", { name: "Stodex", exact: true })).toHaveCount(0)
    await expect(timeline.locator('[data-timeline-part-id="prt_avatar_second"]')).toContainText(
      "Second verified reply.",
    )
    await expectMessageGeometry(page)
  })
}

test("message alignment survives narrowing the desktop chat and closing review", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 })
  await open(page, [
    userMessage(),
    assistantMessage([textPart("prt_avatar_review", "Keep the reply and identity visible.")]),
  ])
  const timeline = page.locator('[data-component="session-timeline"]')
  await expect(timeline.locator('[data-component="assistant-avatar"]')).toHaveCount(0)
  await expectMessageGeometry(page)
  const review = page.getByRole("button", { name: "Toggle review", exact: true })
  await review.click()
  await expect(page.locator("#review-panel")).toBeVisible()
  await expect.poll(async () => (await timeline.boundingBox())?.width ?? Infinity).toBeLessThan(900)
  await expectMessageGeometry(page)
  expect(await timeline.evaluate((element) => element.scrollWidth <= element.clientWidth + 1)).toBe(true)
  await review.click()
  await expect(page.locator("#review-panel")).toHaveCount(0)
  await expect.poll(async () => (await timeline.boundingBox())?.width ?? 0).toBeGreaterThanOrEqual(900)
  await expectMessageGeometry(page)
  await expect(timeline.locator('[data-component="assistant-avatar"]')).toHaveCount(0)
})

test("pending, streamed reasoning and completed text stay avatar-free", async ({ page }) => {
  const messages: TimelineMessage[] = [userMessage()]
  const remote = await open(page, messages, true)
  const timeline = page.locator('[data-component="session-timeline"]')
  const avatars = timeline.locator('[data-component="assistant-avatar"]')
  await expect(avatars).toHaveCount(0)
  await expect(avatars).toHaveCount(0)
  const response = assistantMessage([reasoningPart("prt_avatar_stream_reason", "Reviewing the code.")], {
    completed: false,
  })
  messages.push(response)
  await remote.transport.send(messageUpdated(response.info))
  for (const part of response.parts) await remote.transport.send(partUpdated(part))
  await expect(timeline.locator(".assistant-process-header")).toBeVisible()
  await expect(avatars).toHaveCount(0)
  await remote.transport.send(partUpdated(textPart("prt_avatar_stream_text", "Verified")))
  await remote.transport.send(partDelta("prt_avatar_stream_text", " result."))
  await expect(timeline.locator('[data-timeline-part-id="prt_avatar_stream_text"]')).toContainText("Verified result.")
  await expect(avatars).toHaveCount(0)
  const finished = assistantMessage([
    {
      ...reasoningPart("prt_avatar_stream_reason", "Reviewing the code."),
      time: { start: 1700000001000, end: 1700000002000 },
    },
    textPart("prt_avatar_stream_text", "Verified result."),
  ])
  messages[1] = finished
  remote.idle()
  await remote.transport.send(partUpdated(finished.parts[0]!))
  await remote.transport.send(messageUpdated(finished.info))
  await remote.transport.send(status("idle"))
  await expect(timeline.locator(".assistant-process-header")).toHaveAttribute("aria-expanded", "false")
  await expect(avatars).toHaveCount(0)
  await page.reload()
  await expect(avatars).toHaveCount(0)
  await expect(timeline.locator('[data-timeline-part-id="prt_avatar_stream_text"]')).toContainText("Verified result.")
})

test("a retry-only turn keeps one identity when it becomes an error-only response", async ({ page }) => {
  const messages: TimelineMessage[] = [userMessage()]
  const remote = await open(page, messages, true)
  const timeline = page.locator('[data-component="session-timeline"]')
  await remote.transport.send(status("retry"))
  const retry = timeline.locator('[data-timeline-row="Retry"]')
  await expect(retry).toContainText("Rate limited")
  await expect(retry.locator('[data-component="assistant-avatar"]')).toHaveCount(0)
  await expect(timeline.locator('[data-component="assistant-avatar"]')).toHaveCount(0)
  const failed = assistantMessage([], {
    error: { name: "UnknownError", data: { message: "Provider unavailable after retry" } },
  })
  messages.push(failed)
  remote.idle()
  await remote.transport.send(messageUpdated(failed.info))
  await remote.transport.send(status("idle"))
  await expect(retry).toHaveCount(0)
  const error = timeline.locator('[data-timeline-row="Error"]')
  await expect(error.locator(".error-card")).toHaveText("Provider unavailable after retry")
  await expect(error.locator('[data-component="assistant-avatar"]')).toHaveCount(0)
  await expect(timeline.locator('[data-component="assistant-avatar"]')).toHaveCount(0)
  await page.reload()
  await expect(error.locator(".error-card")).toHaveText("Provider unavailable after retry")
  await expect(error.locator('[data-component="assistant-avatar"]')).toHaveCount(0)
  await expect(timeline.locator('[data-component="assistant-avatar"]')).toHaveCount(0)
})

test("virtualized history restores a single identity for a turn containing continued assistant messages", async ({
  page,
}) => {
  const messages: TimelineMessage[] = [
    userMessage(),
    assistantMessage([textPart("prt_avatar_continuation_a", "Initial inspection before continuing.")]),
    assistantMessage([textPart("prt_avatar_continuation_b", "Completed after continuing the same turn.")], {
      id: "msg_1002_avatar_continued",
      parentID: userID,
      created: 1700000003000,
    }),
    ...Array.from({ length: 50 }, (_, index) => {
      const id = `msg_2${String(index).padStart(4, "0")}_user`
      return [
        userMessage(undefined, { id, created: 1700000100000 + index * 10000 }),
        assistantMessage(
          [
            textPart(
              `prt_avatar_history_${index}`,
              `History reply ${index}.\n\n${"The existing transcript remains available when scrolling. ".repeat(8)}`,
            ),
          ],
          {
            id: `msg_2${String(index).padStart(4, "0")}_written`,
            parentID: id,
            created: 1700000101000 + index * 10000,
          },
        ),
      ]
    }).flat(),
  ]
  await open(page, messages)
  const timeline = page.locator('[data-component="session-timeline"]')
  const scroller = timeline.locator(".scroll-view__viewport", { has: page.locator("[data-timeline-row]") })
  const identity = timeline.locator('[data-timeline-part-id="prt_avatar_continuation_b"]')
  await scroller.evaluate((element) => {
    element.dispatchEvent(new WheelEvent("wheel", { bubbles: true, cancelable: true, deltaY: -1000 }))
    element.scrollTop = 0
  })
  await expect(identity).toBeVisible()
  await expect(identity).toHaveCount(1)
  await expect(timeline.locator('[data-timeline-part-id="prt_avatar_continuation_b"]')).toContainText(
    "Completed after continuing",
  )
  await expect(identity).toHaveCount(1)
  await scroller.evaluate((element) => {
    element.scrollTop = element.scrollHeight
  })
  await expect(identity).toHaveCount(0)
  expect(await timeline.locator('[data-component="assistant-avatar"]').count()).toBeLessThan(51)
  await scroller.evaluate((element) => {
    element.scrollTop = 0
  })
  await expect(identity).toBeVisible()
  await expect(identity).toHaveCount(1)
  await expect(timeline.locator('[data-timeline-part-id="prt_avatar_continuation_b"]')).toContainText(
    "Completed after continuing",
  )
  await expect(page).toHaveURL(new RegExp(`/session/${sessionID}$`))
})
