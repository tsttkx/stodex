import { expect, test, type Page } from "@playwright/test"
import { base64Encode } from "@stodex-ai/core/util/encode"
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
  type TimelineEvent,
  type TimelineMessage,
} from "../performance/timeline-stability/fixture"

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

async function expectAvatarGeometry(page: Page, outside: boolean) {
  const timeline = page.locator('[data-component="session-timeline"]')
  const avatar = timeline.locator('[data-component="assistant-avatar"]').first()
  await avatar.scrollIntoViewIfNeeded()
  const bounds = await avatar.evaluate((element) => {
    const row = element.closest<HTMLElement>("[data-timeline-row]")!
    const container = row.querySelector<HTMLElement>('[data-slot="session-turn-message-container"]')!
    const viewport = element.closest<HTMLElement>(".scroll-view__viewport")!
    const composer = document.querySelector<HTMLElement>(
      '[data-component="session-composer"] [data-component="prompt-input"]',
    )!
    const box = element.getBoundingClientRect()
    const content = container.getBoundingClientRect()
    const style = getComputedStyle(container)
    return {
      left: box.left,
      right: box.right,
      viewportLeft: viewport.getBoundingClientRect().left,
      viewportRight: viewport.getBoundingClientRect().right,
      rowLeft: row.getBoundingClientRect().left,
      contentLeft: content.left + parseFloat(style.paddingLeft),
      contentWidth: content.width - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight),
      composerLeft: composer.getBoundingClientRect().left,
      paddingLeft: parseFloat(style.paddingLeft),
    }
  })
  expect(bounds.left).toBeGreaterThanOrEqual(bounds.viewportLeft)
  expect(bounds.right).toBeLessThanOrEqual(bounds.viewportRight)
  expect(bounds.right).toBeLessThanOrEqual(bounds.contentLeft)
  if (outside) {
    expect(bounds.left).toBeLessThan(bounds.rowLeft)
    expect(bounds.paddingLeft).toBe(20)
    expect(Math.abs(bounds.contentWidth - 780)).toBeLessThanOrEqual(1)
    expect(Math.abs(bounds.contentLeft - bounds.composerLeft)).toBeLessThanOrEqual(4)
    return
  }
  expect(bounds.left).toBeGreaterThanOrEqual(bounds.rowLeft)
  expect(bounds.paddingLeft).toBeGreaterThanOrEqual(60)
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
    await expect(avatars).toHaveCount(2)
    await expect(avatars.getByRole("img", { name: "Stodex", exact: true })).toHaveCount(2)
    await expect(timeline.locator('[data-timeline-row="UserMessage"] [data-component="assistant-avatar"]')).toHaveCount(
      0,
    )
    const process = timeline.locator(".assistant-process-header")
    await process.click()
    await expect(process).toHaveAttribute("aria-expanded", "true")
    await expect(avatars).toHaveCount(2)
    await process.click()
    await expect(process).toHaveAttribute("aria-expanded", "false")
    const first = timeline.locator(`[data-component="assistant-avatar"][data-user-message-id="${userID}"]`)
    await first.scrollIntoViewIfNeeded()
    const avatarBox = await first.boundingBox()
    const processBox = await process.boundingBox()
    expect(avatarBox).not.toBeNull()
    expect(processBox).not.toBeNull()
    expect(avatarBox!.width).toBeGreaterThanOrEqual(24)
    expect(avatarBox!.x).toBeGreaterThanOrEqual(0)
    expect(avatarBox!.x + avatarBox!.width).toBeLessThanOrEqual(processBox!.x)
    expect(Math.abs(avatarBox!.y - processBox!.y)).toBeLessThanOrEqual(8)
    expect(await timeline.evaluate((element) => element.scrollWidth <= element.clientWidth + 1)).toBe(true)
    await expectAvatarGeometry(page, width === 1280)
    await page.reload()
    await expect(avatars).toHaveCount(2)
    await expect(avatars.getByRole("img", { name: "Stodex", exact: true })).toHaveCount(2)
    await expect(timeline.locator('[data-timeline-part-id="prt_avatar_second"]')).toContainText(
      "Second verified reply.",
    )
    await expectAvatarGeometry(page, width === 1280)
  })
}

test("assistant identity moves inside a narrowed desktop chat and outside again when review closes", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 900 })
  await open(page, [
    userMessage(),
    assistantMessage([textPart("prt_avatar_review", "Keep the reply and identity visible.")]),
  ])
  const timeline = page.locator('[data-component="session-timeline"]')
  await expect(timeline.locator('[data-component="assistant-avatar"]')).toHaveCount(1)
  await expectAvatarGeometry(page, true)
  const review = page.getByRole("button", { name: "Toggle review", exact: true })
  await review.click()
  await expect(page.locator("#review-panel")).toBeVisible()
  await expect.poll(async () => (await timeline.boundingBox())?.width ?? Infinity).toBeLessThan(900)
  await expectAvatarGeometry(page, false)
  expect(await timeline.evaluate((element) => element.scrollWidth <= element.clientWidth + 1)).toBe(true)
  await review.click()
  await expect(page.locator("#review-panel")).toHaveCount(0)
  await expect.poll(async () => (await timeline.boundingBox())?.width ?? 0).toBeGreaterThanOrEqual(900)
  await expectAvatarGeometry(page, true)
  await expect(timeline.locator('[data-component="assistant-avatar"]')).toHaveCount(1)
})

test("one Stodex identity follows pending, streamed reasoning and completed text without duplication", async ({
  page,
}) => {
  const messages: TimelineMessage[] = [userMessage()]
  const remote = await open(page, messages, true)
  const timeline = page.locator('[data-component="session-timeline"]')
  const avatars = timeline.locator('[data-component="assistant-avatar"]')
  await expect(avatars).toHaveCount(1)
  await expect(avatars.getByRole("img", { name: "Stodex", exact: true })).toBeVisible()
  const response = assistantMessage([reasoningPart("prt_avatar_stream_reason", "Reviewing the code.")], {
    completed: false,
  })
  messages.push(response)
  await remote.transport.send(messageUpdated(response.info))
  for (const part of response.parts) await remote.transport.send(partUpdated(part))
  await expect(timeline.locator(".assistant-process-header")).toBeVisible()
  await expect(avatars).toHaveCount(1)
  await remote.transport.send(partUpdated(textPart("prt_avatar_stream_text", "Verified")))
  await remote.transport.send(partDelta("prt_avatar_stream_text", " result."))
  await expect(timeline.locator('[data-timeline-part-id="prt_avatar_stream_text"]')).toContainText("Verified result.")
  await expect(avatars).toHaveCount(1)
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
  await expect(avatars).toHaveCount(1)
  await page.reload()
  await expect(avatars).toHaveCount(1)
  await expect(timeline.locator('[data-timeline-part-id="prt_avatar_stream_text"]')).toContainText("Verified result.")
})

test("a retry-only turn keeps one identity when it becomes an error-only response", async ({ page }) => {
  const messages: TimelineMessage[] = [userMessage()]
  const remote = await open(page, messages, true)
  const timeline = page.locator('[data-component="session-timeline"]')
  await remote.transport.send(status("retry"))
  const retry = timeline.locator('[data-timeline-row="Retry"]')
  await expect(retry).toContainText("Rate limited")
  await expect(
    retry.locator('[data-component="assistant-avatar"]').getByRole("img", { name: "Stodex", exact: true }),
  ).toBeVisible()
  await expect(timeline.locator('[data-component="assistant-avatar"]')).toHaveCount(1)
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
  await expect(
    error.locator('[data-component="assistant-avatar"]').getByRole("img", { name: "Stodex", exact: true }),
  ).toBeVisible()
  await expect(timeline.locator('[data-component="assistant-avatar"]')).toHaveCount(1)
  await page.reload()
  await expect(error.locator(".error-card")).toHaveText("Provider unavailable after retry")
  await expect(error.locator('[data-component="assistant-avatar"]')).toHaveCount(1)
  await expect(timeline.locator('[data-component="assistant-avatar"]')).toHaveCount(1)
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
  const identity = timeline.locator(`[data-component="assistant-avatar"][data-user-message-id="${userID}"]`)
  await scroller.evaluate((element) => {
    element.dispatchEvent(new WheelEvent("wheel", { bubbles: true, cancelable: true, deltaY: -1000 }))
    element.scrollTop = 0
  })
  await expect(identity.getByRole("img", { name: "Stodex", exact: true })).toBeVisible()
  await expect(identity).toHaveCount(1)
  const process = timeline.locator(
    `[data-timeline-row="Process"][data-message-id="${userID}"] .assistant-process-header`,
  )
  await process.click()
  await expect(process).toHaveAttribute("aria-expanded", "true")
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
  await expect(identity.getByRole("img", { name: "Stodex", exact: true })).toBeVisible()
  await expect(identity).toHaveCount(1)
  await expect(process).toHaveAttribute("aria-expanded", "true")
  await expect(timeline.locator('[data-timeline-part-id="prt_avatar_continuation_b"]')).toContainText(
    "Completed after continuing",
  )
  await expect(page).toHaveURL(new RegExp(`/session/${sessionID}$`))
})
