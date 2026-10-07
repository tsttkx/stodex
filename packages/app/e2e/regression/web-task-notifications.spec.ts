import { expect, test, type Page } from "@playwright/test"
import { base64Encode } from "@stodex-ai/core/util/encode"
import type { SessionMessage } from "@stodex-ai/sdk/v2/client"
import { fixture } from "../smoke/session-timeline.fixture"
import { mockStodexServer } from "../utils/mock-server"
import { installSseTransport } from "../utils/sse-transport"
import { session, sessionID } from "../performance/timeline-stability/fixture"

const killed =
  '<task-notification>\n<task-id>task_review</task-id>\n<tool-use-id>call_review</tool-use-id>\n<output-file>task:task_review</output-file>\n<status>killed</status>\n<summary>Agent "审查认证 URL 修复" cancelled: stopped</summary>\n</task-notification>'
const user: SessionMessage = {
  type: "user",
  id: "msg_1000_notification_user",
  text: "Review the isolated project",
  time: { created: 1 },
}

async function setup(page: Page) {
  const transport = await installSseTransport<unknown>(page, { server: fixture.serverKey })
  await mockStodexServer(page, {
    sessions: [session()],
    directory: session().directory,
    project: fixture.project,
    provider: fixture.provider,
    pageMessages: () => ({ items: [] }),
    sessionStatus: { [sessionID]: { type: "idle" } },
  })
  await page.addInitScript(() =>
    localStorage.setItem("settings.v3", JSON.stringify({ general: { newLayoutDesigns: true } })),
  )
  return transport
}
const href = `/server/${base64Encode(fixture.serverKey)}/session/${sessionID}`

test("native task notification streams as the CLI status summary and retains raw copy after snapshot and reload", async ({
  page,
  context,
}) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"])
  const transport = await setup(page)
  const notification: SessionMessage = {
    type: "user",
    id: "msg_task_notification_task_review",
    text: killed,
    time: { created: 2 },
  }
  const messages = [user]
  const state = { hold: false }
  const gate = Promise.withResolvers<void>()
  await page.route(
    (url) => url.pathname === `/api/session/${sessionID}/message`,
    async (route) => {
      if (state.hold) await gate.promise
      return route.fulfill({ json: { data: [...messages].reverse(), cursor: {} } })
    },
  )
  try {
    await page.goto(href)
    await transport.waitForConnection()
    await expect(page.locator('[data-component="user-message"]')).toContainText(user.text)
    messages.push(notification)
    state.hold = true
    await transport.send({
      directory: session().directory,
      payload: {
        id: "evt_task_notification_live",
        type: "session.next.prompted",
        properties: {
          sessionID,
          messageID: notification.id,
          timestamp: 2,
          prompt: { text: killed },
          delivery: "steer",
        },
      },
    })
    const notice = page.locator('[data-component="web-task-notification"]')
    await expect(notice).toHaveAttribute("data-status", "killed")
    await expect(notice.locator('[data-slot="notification-summary"]')).toHaveText(
      'Agent "审查认证 URL 修复" cancelled: stopped',
    )
    await expect(notice).not.toContainText("<task-notification>")
    await expect(page.locator('[data-component="user-message"]')).toHaveCount(1)
    await notice.getByRole("button", { name: "Copy", exact: true }).click()
    await expect
      .poll(() => page.evaluate(() => navigator.clipboard.readText().then((text) => text.replaceAll("\r\n", "\n"))))
      .toBe(killed)
    state.hold = false
    gate.resolve()
    await page.reload()
    await expect(notice).toHaveCount(1)
    await expect(notice.locator('[data-slot="notification-summary"]')).toHaveText(
      'Agent "审查认证 URL 修复" cancelled: stopped',
    )
    await expect(page.locator('[data-timeline-row="UserMessage"]')).toHaveCount(2)
    const order = await page
      .locator('[data-timeline-row="UserMessage"]')
      .evaluateAll((elements) => elements.map((element) => element.getAttribute("data-message-id")))
    expect(order).toEqual([user.id, notification.id])
  } finally {
    gate.resolve()
  }
})

test("snapshot notifications reuse CLI completion duration and failed workflow summaries without swallowing user XML", async ({
  page,
}) => {
  await setup(page)
  const messages: SessionMessage[] = [
    user,
    { type: "user", id: "msg_2000_user_xml", text: killed, time: { created: 2 } },
    {
      type: "user",
      id: "msg_task_notification_completed",
      text: '<task-notification><task-id>task_a</task-id><status>completed</status><summary>Agent "Review" completed</summary><usage><duration_ms>107000</duration_ms></usage></task-notification>',
      time: { created: 3 },
    },
    {
      type: "user",
      id: "msg_workflow_notification_failure",
      text: '<task-notification><task-id>run_a</task-id><status>failed</status><task-type>local_workflow</task-type><summary>Workflow failed</summary><result>&lt;coordinator-event execution="run_a" status="failed"&gt;<!--planning-session:hidden-->Actual failure&lt;/coordinator-event&gt;</result></task-notification>',
      time: { created: 4 },
    },
  ]
  await page.route(
    (url) => url.pathname === `/api/session/${sessionID}/message`,
    (route) => route.fulfill({ json: { data: [...messages].reverse(), cursor: {} } }),
  )
  await page.goto(href)
  const notices = page.locator('[data-component="web-task-notification"]')
  await expect(notices).toHaveCount(2)
  await expect(
    notices.filter({
      has: page.locator('[data-slot="notification-summary"]', { hasText: 'Agent "Review" finished · 1m 47s' }),
    }),
  ).toHaveAttribute("data-status", "completed")
  await expect(notices.locator('[data-slot="notification-summary"]')).toContainText([
    'Agent "Review" finished · 1m 47s',
    "Workflow failed\nActual failure",
  ])
  await expect(page.locator('[data-message-id="msg_2000_user_xml"] [data-slot="user-message-text"]')).toHaveText(killed)
  await expect(page.locator('[data-component="user-message"]')).toHaveCount(2)
  await page.reload()
  await expect(notices).toHaveCount(2)
  await expect(page.locator('[data-message-id="msg_2000_user_xml"] [data-slot="user-message-text"]')).toHaveText(killed)
})

test("explicit origin is honored but an incomplete reserved envelope stays visible as original text", async ({
  page,
}) => {
  await setup(page)
  const broken = "<task-notification><task-id>partial</task-id>"
  const messages: SessionMessage[] = [
    user,
    {
      type: "user",
      id: "msg_2000_origin",
      text: killed,
      metadata: { taskNotification: true, origin: { kind: "task-notification" } },
      time: { created: 2 },
    },
    { type: "user", id: "msg_task_notification_partial", text: broken, time: { created: 3 } },
  ]
  await page.route(
    (url) => url.pathname === `/api/session/${sessionID}/message`,
    (route) => route.fulfill({ json: { data: [...messages].reverse(), cursor: {} } }),
  )
  await page.goto(href)
  await expect(page.locator('[data-component="web-task-notification"]')).toHaveCount(1)
  await expect(
    page.locator('[data-message-id="msg_task_notification_partial"] [data-slot="user-message-text"]'),
  ).toHaveText(broken)
  await expect(page.locator('[data-component="user-message"]')).toHaveCount(2)
})
