import { expect, test, type Page } from "@playwright/test"
import { base64Encode } from "@stodex-ai/core/util/encode"
import type { SessionMessage } from "@stodex-ai/sdk/v2/client"
import { asyncTaskTool } from "../../src/context/session-v2-tool.fixture"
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
  await page.addInitScript((server) => {
    localStorage.setItem("settings.v3", JSON.stringify({ general: { newLayoutDesigns: true } }))
    localStorage.setItem("stodex.global.dat:server", JSON.stringify({ list: [server] }))
  }, fixture.serverKey)
  return transport
}
const href = `/server/${base64Encode(fixture.serverKey)}/session/${sessionID}`

for (const colorScheme of ["light", "dark"] as const)
  test(`Web status symbols and task states use neutral line icons in ${colorScheme} mode`, async ({ page, context }, info) => {
    await context.grantPermissions(["clipboard-read", "clipboard-write"])
    await page.setViewportSize({ width: 1050, height: 1050 })
    await page.emulateMedia({ colorScheme })
    await setup(page)
    const answer = "⚠️ Check the command result.\n\n✅ The frontend is ready.\n\n🔴 The backend stopped.\n\nInline literal `⚠️ code sample`.\n\n```text\n✅ Original output\n```"
    const messages: SessionMessage[] = [
      user,
      { type: "assistant", id: "msg_neutral_answer", agent: "general",
        model: { providerID: "stodex", id: "test" }, time: { created: 2, completed: 3 }, finish: "stop",
        content: [{ id: "txt_neutral", type: "text", text: answer }] },
      ...["failed", "warning", "completed"].map((status, i): SessionMessage => ({
        type: "user", id: `msg_monitor_neutral_${i}`, time: { created: 4 + i },
        text: `<task-notification><task-id>job_neutral_${i}</task-id><status>${status}</status><summary>Command ${i}</summary><result>Actual ${status} result</result></task-notification>`,
      })),
    ]
    await page.route(url => url.pathname === `/api/session/${sessionID}/message`, route => route.fulfill({
      json: { data: messages.toReversed(), cursor: {} },
    }))
    await page.goto(href)
    const markdown = page.locator('[data-timeline-part-id="txt_neutral"] [data-component="markdown"]')
    const symbols = markdown.locator('[data-web-status-symbol]')
    await expect(symbols).toHaveCount(3)
    await expect(markdown.locator("pre code")).toHaveText("✅ Original output\n")
    await expect(markdown.locator("code").filter({ hasText: "⚠️ code sample" })).toHaveText("⚠️ code sample")
    const notices = page.locator('[data-component="web-task-notification"]')
    await expect(notices).toHaveCount(3)
    const neutral = await notices.first().evaluate(el => getComputedStyle(el).color)
    for (const node of await notices.locator('[data-slot="notification-state"], [data-slot="notification-status"]').all())
      await expect(node).toHaveCSS("color", neutral)
    for (const symbol of await symbols.all()) {
      await expect(symbol).toHaveCSS("color", neutral)
      await expect(symbol.locator("svg")).toHaveAttribute("fill", "none")
      await expect(symbol.locator("span")).toHaveAttribute("hidden", "")
    }
    await notices.first().getByRole("button", { name: "Command 0" }).click()
    await expect(notices.first().locator('[data-slot="notification-detail"]')).toHaveText("Actual failed result")
    const footer = page.locator(".web-response-footer").first()
    await footer.hover()
    await footer.getByRole("button", { name: "Copy response", exact: true }).click()
    await expect.poll(() => page.evaluate(async () => (await navigator.clipboard.readText()).replace(/\r\n/g, "\n"))).toBe(answer)
    await page.screenshot({ path: info.outputPath(`neutral-status-${colorScheme}.png`) })
  })

test("a background command receipt continues the Web activity without a second prompt gap", async ({ page }) => {
  await setup(page)
  const id = "msg_task_notification_job_api"
  const receipt: SessionMessage = {
    type: "user", id, time: { created: 5 },
    text: '<task-notification><task-id>job_api</task-id><status>failed</status><summary>Background task "Start local API" failed (exit code 1)</summary><result>Command failed with exit code 1</result></task-notification>',
  }
  await page.route(url => url.pathname === `/api/session/${sessionID}/message`, route => route.fulfill({ json: {
    data: [receipt, { type: "assistant", id: "msg_launch_shell", agent: "general",
      model: { providerID: "stodex", id: "test" }, time: { created: 2, completed: 4 }, finish: "tool-calls",
      content: [{ type: "text", id: "txt_launch", text: "Starting the API." }] }, user], cursor: {},
  } }))
  await page.goto(href)
  const row = page.locator('[data-component="web-task-notification"][data-shell]')
  await expect(row.locator('[data-slot="notification-summary"]')).toHaveText("Start local API")
  await expect(row.locator('[data-slot="notification-state"]')).toContainText("1")
  await expect(page.locator(`[data-timeline-key="turn-gap:${id}"]`)).toHaveCount(0)
  await expect(page.locator(`[data-timeline-key="footer:${user.id}"]`)).toHaveCount(0)
  await row.getByRole("button", { name: "Start local API" }).click()
  await expect(row.locator('[data-slot="notification-detail"]')).toHaveText("Command failed with exit code 1")
})

test("agent progress renders with its sender and keeps a human copy in its own bubble", async ({ page }) => {
  await setup(page)
  const from = { agentId: "ses_child", taskID: "task_public", name: "Implement public evaluation experiments" }
  const body = "Public framework inspected; implementing 48 frozen cases."
  const text = `<agent-message>\n${JSON.stringify({ from, message: body })}\n</agent-message>`
  const messages: SessionMessage[] = [
    user,
    { id: "msg_progress", type: "user", text, time: { created: 2 }, metadata: {
      ordinaryTaskProgress: true, origin: { kind: "agent-message", sessionID: from.agentId, taskID: from.taskID },
    } },
    { id: "msg_paste", type: "user", text, time: { created: 3 } },
  ]
  await page.route(url => url.pathname === `/api/session/${sessionID}/message`,
    route => route.fulfill({ json: { data: [...messages].reverse(), cursor: {} } }))
  await page.goto(href)
  const notice = page.locator('[data-component="web-task-notification"][data-agent="true"]')
  await expect(notice.locator('[data-action="open-activity-agent"]')).toHaveText(from.name)
  await expect(notice.locator('[data-slot="notification-detail"]')).toHaveCount(0)
  await expect(page.locator('[data-component="user-message"]')).toHaveCount(2)
  await expect(page.locator('[data-message-id="msg_paste"] [data-slot="user-message-text"]')).toHaveText(text)
})

async function publishWorkflow(page: Page) {
  // A launch tool/notification is not an authoritative run. The Workflow card
  // uses its execution API; fixture data must provide that separate boundary.
  await page.route(
    (url) => url.pathname.endsWith("/dynamic-workflow/state"),
    (route) =>
      route.fulfill({
        json: {
          runs: [
            {
              runId: "notification-audit",
              hostSessionID: sessionID,
              workflowName: "notification-audit",
              status: "running",
              agents: [],
              phases: [],
              agentCount: 0,
              startedAt: 1700000000000,
              updatedAt: 1700000000000,
            },
          ],
        },
      }),
  )
}

for (const width of [390, 1280]) {
  test(`notification Markdown is lazy, readable and safe at ${width}px`, async ({ page }) => {
    await setup(page)
    await page.setViewportSize({ width, height: 900 })
    const messages: SessionMessage[] = [
      user,
      {
        type: "user",
        id: "msg_monitor_markdown",
        time: { created: 2 },
        text:
          "<task-notification><task-id>checks</task-id><task-type>local_shell</task-type><status>failed</status><summary>Workflow 审查未通过</summary><result>" +
          "## 审查结果\n\n| 检查项 | 结论 |\n| --- | --- |\n| 原创性核验 | **未通过** |\n| 工具回归 | 通过 |\n\n" +
          "- 保留已提交的审查证据\n- 修复后再进入交付\n\n`C:\\reports\\result.md`\n\n" +
          '<img src=x onerror="window.__notificationXss=true">\n<script>window.__notificationXss=true</script>' +
          "</result></task-notification>",
      },
    ]
    await page.route(
      (url) => url.pathname === `/api/session/${sessionID}/message`,
      (route) => route.fulfill({ json: { data: messages.toReversed(), cursor: {} } }),
    )
    await page.goto(href)
    const notice = page.locator('[data-component="web-task-notification"]')
    const toggle = notice.locator('[data-action="notification-toggle"]')
    await expect(toggle).toBeVisible()
    await expect(notice.locator('[data-component="markdown"]')).toHaveCount(0)
    await toggle.focus()
    await page.keyboard.press("Enter")
    const heading = notice.getByRole("heading", { name: "审查结果", exact: true })
    await expect(heading).toBeVisible()
    await expect(notice.getByRole("table")).toBeVisible()
    await expect(notice.getByRole("cell", { name: "未通过", exact: true }).locator("strong")).toBeVisible()
    await expect(notice.getByText("Workflow 审查未通过", { exact: true })).toHaveCount(1)
    expect(await heading.evaluate((element) => parseFloat(getComputedStyle(element).fontSize))).toBeLessThanOrEqual(14)
    await expect(notice.locator("li")).toHaveCount(2)
    expect(await page.evaluate(() => Reflect.get(window, "__notificationXss"))).toBeUndefined()
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true)
    expect(
      await notice.locator('[data-slot="notification-state"]').evaluate((element) => getComputedStyle(element).color),
    ).toBe(await notice.evaluate((element) => getComputedStyle(element).color))
    expect(
      await notice
        .locator('[data-slot="notification-status"] svg')
        .evaluate((element) => getComputedStyle(element).color),
    ).toBe(
      await notice.locator('[data-slot="notification-state"]').evaluate((element) => getComputedStyle(element).color),
    )
    await toggle.click()
    await expect(notice.locator('[data-component="markdown"]')).toHaveCount(0)
    await toggle.click()
    await expect(notice.getByRole("table")).toBeVisible()
    await toggle.evaluate((element) => element.blur())
    await notice.screenshot({ path: `.tmp/workflow-notification-${width}.png` })
  })
}

for (const kind of ["ordinary task completion", "Team message"] as const)
  test(`${kind} keeps the final response footer and the matching compact activity`, async ({ page }) => {
    await setup(page)
    const reply = (id: string, text: string, created: number): SessionMessage => ({
      type: "assistant",
      id,
      agent: "general",
      model: { providerID: "stodex", id: "claude-opus-4-6" },
      time: { created, completed: created + 1 },
      finish: "stop",
      content: [{ id: `txt_${id}`, type: "text", text }],
    })
    const messages: SessionMessage[] = [
      user,
      reply("msg_launch", "Review started.", 2),
      {
        type: "user",
        id: kind === "Team message" ? "msg_team_delivery" : "msg_task_notification_task_review",
        text:
          kind === "Team message"
            ? '<teammate-message from="Review" summary="Review stopped">The isolated review is stopped.</teammate-message>'
            : killed,
        metadata:
          kind === "Team message"
            ? {
                origin: { kind: "team-message", sessionID: "ses_review" },
                teamMessage: { from: "Review", senderSessionID: "ses_review" },
              }
            : undefined,
        time: { created: 4 },
      },
      reply("msg_done", "The agent was stopped; this is the final report.", 5),
    ]
    await page.route(
      (url) => url.pathname === `/api/session/${sessionID}/message`,
      (route) => route.fulfill({ json: { data: messages.toReversed(), cursor: {} } }),
    )
    await page.route(
      (url) => url.pathname === `/api/session/${sessionID}/agent-tasks`,
      (route) =>
        route.fulfill({
          json: {
            data: [
              {
                taskID: "task_review",
                childID: "ses_review",
                parentID: sessionID,
                name: "Review",
                description: "Review the isolated project",
                agent: "general",
                state: "settled",
                timeCreated: 1,
                timeUpdated: 4,
                outcome: { status: "cancelled", reason: "stopped" },
              },
            ],
          },
        }),
    )
    await page.goto(href)
    const check = async () => {
      await expect(page.getByText("Review started.", { exact: true })).toBeVisible()
      await expect(page.getByText("The agent was stopped; this is the final report.", { exact: true })).toBeVisible()
      await expect(page.locator('[data-component="web-task-notification"]')).toHaveCount(
        kind === "Team message" ? 0 : 1,
      )
      await expect(page.locator('[data-component="user-message"]')).toHaveCount(1)
      await expect(page.locator('[data-slot="text-part-copy-wrapper"]')).toHaveCount(1)
      await page.locator('[data-action="subagents-menu"]').click()
      await page.locator('[data-action="subagents-toggle"]').click()
      await expect(page.locator('[data-subagent-session-id="ses_review"]')).toHaveAttribute(
        "data-subagent-status",
        "cancelled",
      )
    }
    await check()
    await page.reload()
    await check()
  })

test("agent notifications show compact status without exposing workflow transport or swallowing user XML", async ({
  page,
}) => {
  await setup(page)
  await publishWorkflow(page)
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
  await expect(notices).toHaveCount(1)
  await page.locator('[data-action="subagents-menu"]').click()
  await expect(page.locator('[data-component="web-agent-activity"]')).toHaveCount(0)
  await expect(page.locator('[data-action="workflows-toggle"]')).toBeVisible()
  await expect(notices).toHaveCount(1)
  await page.locator('[data-action="subagents-menu"]').click()
  await expect(page.locator('[data-message-id="msg_2000_user_xml"] [data-slot="user-message-text"]')).toHaveText(killed)
  await expect(page.locator('[data-component="user-message"]')).toHaveCount(2)
  await page.reload()
  await expect(notices).toHaveCount(1)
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

for (const width of [1280, 390]) {
  test(`non-agent notification rows preserve status, keyboard details and exact copy at ${width}px`, async ({
    page,
    context,
  }) => {
    await context.grantPermissions(["clipboard-read", "clipboard-write"])
    await page.setViewportSize({ width, height: 1000 })
    await page.emulateMedia({ colorScheme: width === 390 ? "dark" : "light" })
    await setup(page)
    const result = Array.from(
      { length: 40 },
      (_, index) => `检查 ${index + 1}：保留真实失败原因及修订建议，不声称任务成功。`,
    ).join("\n")
    const text = `<task-notification><task-id>review</task-id><status>failed</status><task-type>local_shell</task-type><summary>Review failed: one required check did not pass</summary><result>${result}</result></task-notification>`
    const messages: SessionMessage[] = [
      user,
      {
        type: "assistant",
        id: "msg_1001_activity_reply",
        agent: "general",
        model: { providerID: "stodex", id: "claude-opus-4-6" },
        time: { created: 2, completed: 3 },
        finish: "stop",
        content: [{ id: "txt_activity", type: "text", text: "Reviewing the independent checks." }],
      },
      {
        type: "user",
        id: "msg_monitor_msg_2000_activity",
        time: { created: 4 },
        text,
      },
      {
        type: "user",
        id: "msg_task_notification_msg_3000_unknown",
        time: { created: 5 },
        text: "<task-notification><task-id>future</task-id><status>future-state</status><summary>Additional activity received</summary></task-notification>",
      },
    ]
    await page.route(
      (url) => url.pathname === `/api/session/${sessionID}/message`,
      (route) => route.fulfill({ json: { data: [...messages].reverse(), cursor: {} } }),
    )
    await page.goto(href)
    const notice = page.locator('[data-component="web-task-notification"][data-status="failed"]')
    const toggle = notice.locator('[data-action="notification-toggle"]')
    const detail = notice.locator('[data-slot="notification-detail"]')
    await expect(toggle).toHaveAttribute("aria-expanded", "false")
    await expect(detail).toBeHidden()
    await expect(notice.locator('[data-slot="notification-state"]')).toHaveText("Failed")
    await expect(notice.locator('[data-slot="notification-status"] svg[data-notification-status-icon]')).toHaveAttribute("fill", "none")
    await expect(page.locator('[data-status="future-state"] [data-slot="notification-state"]')).toHaveText("unknown")
    await expect(page.locator('[data-component="assistant-avatar"]')).toHaveCount(0)
    await expect(page.locator('[data-component="user-message"]')).toHaveCount(1)
    await toggle.focus()
    await page.keyboard.press("Enter")
    await expect(toggle).toBeFocused()
    await expect(toggle).toHaveAttribute("aria-expanded", "true")
    await expect(detail).toHaveText(result)
    const output = detail.locator("pre")
    await output.hover()
    const viewport = page.locator('[data-component="session-timeline"] .scroll-view__viewport').first()
    const scrollTop = await viewport.evaluate((element) => element.scrollTop)
    await page.mouse.wheel(0, 160)
    await expect.poll(() => output.evaluate((element) => element.scrollTop)).toBeGreaterThan(0)
    expect(Math.abs((await viewport.evaluate((element) => element.scrollTop)) - scrollTop)).toBeLessThanOrEqual(1)
    const bounds = await notice.evaluate((element) => {
      const rect = element.getBoundingClientRect()
      const content = element.closest('[data-component="session-timeline"]')?.getBoundingClientRect()
      return {
        left: rect.left,
        right: rect.right,
        contentLeft: content?.left,
        page: document.documentElement.scrollWidth,
        viewport: innerWidth,
      }
    })
    expect(bounds.contentLeft).toBeDefined()
    expect(bounds.left).toBeGreaterThanOrEqual(bounds.contentLeft!)
    expect(bounds.left).toBeGreaterThanOrEqual(0)
    expect(bounds.right).toBeLessThanOrEqual(width)
    expect(bounds.page).toBeLessThanOrEqual(bounds.viewport + 1)
    await notice.getByRole("button", { name: "Copy", exact: true }).click()
    await expect
      .poll(() => page.evaluate(() => navigator.clipboard.readText().then((value) => value.replaceAll("\r\n", "\n"))))
      .toBe(text)
    await toggle.focus()
    await page.keyboard.press("Space")
    await expect(toggle).toHaveAttribute("aria-expanded", "false")
    await expect(detail).toBeHidden()
    await expect(toggle).toBeFocused()
    await page.reload()
    await expect(toggle).toHaveAttribute("aria-expanded", "false")
    await toggle.click()
    await expect(detail).toHaveText(result)
    await expect(page.locator('[data-component="assistant-avatar"]')).toHaveCount(0)
  })
}

test("long summary-only failures and Workflow advice retain full readable details and distinct states", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 1000 })
  await setup(page)
  const summary = "Review failed: " + "这是一条必须完整阅读的具体失败说明，不依赖鼠标悬浮才能访问。".repeat(8)
  const literal =
    'Before example\n<coordinator-event status="failed">Example only</coordinator-event>\n<!--planning-session:literal-example-->\nAfter example'
  const states = [
    { status: "failed", label: "Failed", summary, result: "" },
    {
      status: "blocked",
      label: "Needs attention",
      summary: "Waiting for a required decision",
      result: "The review must be acknowledged.",
    },
    { status: "advisory", label: "Notice", summary: "Agent documentation note", result: literal },
    { status: "warning", label: "Warning", summary: "Review warning", result: "One optional check needs attention." },
    { status: "paused", label: "Paused", summary: "Review paused", result: "" },
    { status: "permission", label: "Waiting for permission", summary: "Launch approval requested", result: "" },
  ]
  const messages: SessionMessage[] = [
    user,
    ...states.map(
      (item, index): SessionMessage => ({
        id: `msg_task_notification_state_${index}`,
        type: "user",
        time: { created: index + 2 },
        text: `<task-notification><task-id>state_${index}</task-id><status>${item.status}</status><summary>${item.summary}</summary>${item.result ? `<result>${item.result}</result>` : ""}</task-notification>`,
      }),
    ),
  ]
  await page.route(
    (url) => url.pathname === `/api/session/${sessionID}/message`,
    (route) => route.fulfill({ json: { data: [...messages].reverse(), cursor: {} } }),
  )
  await page.goto(href)
  for (const item of states) {
    const notice = page.locator(`[data-component="web-task-notification"][data-status="${item.status}"]`)
    await expect(notice.locator('[data-slot="notification-state"]')).toHaveText(item.label)
    const toggle = notice.locator('[data-action="notification-toggle"]')
    await toggle.click()
    await expect(notice.locator('[data-slot="notification-detail"]')).toHaveText(item.result || item.summary)
    expect(await notice.evaluate((element) => element.scrollWidth <= element.clientWidth + 1)).toBe(true)
    await toggle.click()
    await expect(toggle).toHaveAttribute("aria-expanded", "false")
  }
  await expect(page.locator('[data-component="user-message"]')).toHaveCount(1)
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true)
})

test("removed agent activity UI does not bring orchestration tools back into the main conversation", async ({
  page,
}) => {
  await setup(page)
  await publishWorkflow(page)
  const names = ["task", "TeamCreate", "SendMessage", "TaskUpdate", "workflow", "coordinator_execution"]
  const messages: SessionMessage[] = [
    user,
    {
      type: "assistant",
      id: "msg_2000_activity",
      agent: "general",
      model: { providerID: "stodex", id: "claude-opus-4-6" },
      time: { created: 2, completed: 3 },
      finish: "stop",
      content: [
        { id: "prose", type: "text", text: "I will explain the results here." },
        ...[...names, "bash"].map((name, index) => ({
          ...asyncTaskTool,
          id: `activity_${index}`,
          name,
          state: {
            ...asyncTaskTool.state,
            input: { description: `${name} operation`, command: "echo ordinary" },
            structured: {},
            content: [{ type: "text" as const, text: `${name} preserved output` }],
          },
        })),
      ],
    },
  ]
  await page.route(
    (url) => url.pathname === `/api/session/${sessionID}/message`,
    (route) => route.fulfill({ json: { data: messages.toReversed(), cursor: {} } }),
  )
  await page.goto(href)
  await expect(page.getByText("I will explain the results here.", { exact: true })).toBeVisible()
  const main = page.locator('[data-component="session-timeline"]')
  await expect(main.locator('[data-tool-part-id="activity_0"]')).toHaveCount(0)
  await expect(main.locator('[data-tool-part-id="activity_4"]')).toHaveCount(0)
  await main.locator(".assistant-process-header").click()
  await expect(main.locator('[data-tool-part-id="activity_6"]')).toBeVisible()
  await expect(main.locator('[data-tool-part-id="activity_6"]')).toContainText("echo ordinary")
  await page.locator('[data-action="subagents-menu"]').click()
  await expect(page.locator('[data-component="web-agent-activity"]')).toHaveCount(0)
  await expect(page.locator('[data-action="workflows-toggle"]')).toBeVisible()
  await expect(page.locator('[data-action="subagents-toggle"]')).toBeVisible()
  for (let index = 0; index < names.length; index++)
    await expect(page.locator(`[data-tool-part-id="activity_${index}"]`)).toHaveCount(0)
})
