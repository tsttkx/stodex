import { expect, test, type Page } from "@playwright/test"
import type { SessionMessage } from "@stodex-ai/sdk/v2"
import { base64Encode } from "@stodex-ai/core/util/encode"
import { fixture } from "../smoke/session-timeline.fixture"
import { session, sessionID } from "../performance/timeline-stability/fixture"
import { mockStodexServer } from "../utils/mock-server"
import { installSseTransport } from "../utils/sse-transport"

const childID = "ses_child_message_parity"
const userID = "msg_child_parity_user"
const answerID = "msg_child_parity_answer"
const user: SessionMessage = { id: userID, type: "user", text: "Inspect the evidence", time: { created: 1000 } }
const assistant = (text: string, busy = false): SessionMessage => ({
  id: answerID,
  type: "assistant",
  agent: "general",
  model: { providerID: "stodex", id: "claude-opus-4-6" },
  time: { created: 2000, ...(!busy ? { completed: 3000 } : {}) },
  ...(!busy ? { finish: "stop" } : {}),
  content: [{ id: "txt_child_parity", type: "text", text }],
})

test("child replies render the same Chinese emphasis and LaTeX as the main transcript", async ({ page }, info) => {
  const { panel } = await open(page, [
    user,
    assistant(
      [
        "**双边会晤是否有后续。**中文正文。",
        String.raw`分式：$\frac{a+b}{c}$。`,
        "\\[\n" + String.raw`\begin{bmatrix}1 & 2 \\ 3 & 4\end{bmatrix}` + "\n\\]",
      ].join("\n\n"),
    ),
  ])
  const markdown = panel.locator('[data-component="markdown"]')
  await expect(markdown.locator("strong")).toHaveText("双边会晤是否有后续。")
  await expect(markdown.locator(".katex")).toHaveCount(2)
  await expect(markdown.locator(".katex-display")).toHaveCount(1)
  await expect(markdown.locator(".katex-error")).toHaveCount(0)
  await page.screenshot({ path: info.outputPath("child-latex.png") })
})

test("child memory notices and saved recaps use the main presentation and footer", async ({ page }) => {
  const { panel, editor } = await open(
    page,
    [
      user,
      assistant("Final evidence report"),
      {
        id: "msg_child_memory",
        type: "synthetic",
        sessionID: childID,
        text: "Internal memory write notification",
        time: { created: 3100 },
        metadata: {
          parentID: userID,
          modelVisible: false,
          memorySavedVerb: "Saved",
          memorySavedPaths: ["memory/preferences.md"],
        },
      },
    ],
    { recap: "Verified the final evidence" },
  )
  const memory = panel.locator('[data-component="web-memory-notice"]')
  await expect(memory).toHaveCount(1)
  await expect(memory).toContainText("Memory updated")
  await memory.locator("summary").click()
  await expect(memory).toContainText("memory/preferences.md")
  await expect(panel).not.toContainText("Internal memory write notification")
  await expect(panel.locator(".web-subagent-recap")).toContainText("Verified the final evidence")
  await expect(panel.locator(".web-subagent-turn-footer")).toHaveCount(1)
  await expect(panel.locator(".web-subagent-turn-footer time")).toHaveCount(0)
  await expect(panel.locator('[data-slot="text-part-meta"]')).toContainText("General")
  await expect(editor).toHaveText("Parent draft stays intact")
})

test("child compaction preserves the shared summary dialog and hides restored context", async ({ page }) => {
  const { panel } = await open(page, [
    user,
    assistant("Original answer remains available"),
    {
      id: "msg_child_compacted",
      type: "compaction",
      reason: "auto",
      summary: "## Preserved evidence\n\nKeep the original constraints.",
      recent: "Recent evidence",
      time: { created: 4000 },
    },
    {
      id: "msg_child_restored",
      type: "synthetic",
      sessionID: childID,
      text: "Restored provider context must stay hidden",
      time: { created: 4200 },
      metadata: { compactionAttachment: true, parentID: userID },
    },
  ])
  await panel.getByRole("button", { name: "View summary", exact: true }).click()
  await expect(page.locator('[data-component="compact-summary"]')).toContainText("Keep the original constraints.")
  await expect(panel).not.toContainText("Restored provider context must stay hidden")
})

for (const interrupted of [false, true]) {
  test(`child compaction failure uses the shared localized notice (interrupted=${interrupted})`, async ({ page }) => {
    const { panel } = await open(page, [
      user,
      assistant("Original answer remains available"),
      {
        id: "msg_child_compaction_failure",
        type: "synthetic",
        sessionID: childID,
        text: "Compaction interrupted before the summary was saved.",
        time: { created: 4000 },
        metadata: { parentID: userID, compactionFailure: { reason: "auto", interrupted } },
      },
    ])
    const failure = panel.locator('[data-component="compact-failure"]')
    await expect(failure).toContainText(interrupted ? "Compaction interrupted" : "Compaction failed")
    await expect(failure).toContainText("Original conversation history")
    await expect(panel).not.toContainText("Compaction interrupted before the summary was saved.")
  })
}

test("child thinking and compaction reuse the same shimmer without a progress bar", async ({ page }) => {
  const { panel, transport } = await open(page, [user, assistant("Checking evidence", true)], { busy: true })
  const thinking = panel.locator('[data-slot="session-turn-thinking"]')
  await expect(thinking.locator('[data-component="text-shimmer"]')).toHaveAttribute("data-active", "true")
  await transport.send({
    directory: session().directory,
    payload: {
      type: "session.next.compaction.started",
      id: "evt_child_compaction_started",
      properties: { sessionID: childID, messageID: "msg_child_new_summary", timestamp: Date.now(), reason: "auto" },
    },
  })
  const compact = panel.locator('[data-component="compact-progress"]')
  await expect(compact).toBeVisible()
  await expect(compact.locator('[data-component="text-shimmer"]')).toHaveAttribute("data-active", "true")
  await expect(compact.getByRole("progressbar")).toHaveCount(0)
  await expect(thinking).toHaveCount(1)
  await transport.send({
    directory: session().directory,
    payload: {
      type: "session.next.compaction.failed",
      id: "evt_child_compaction_interrupted",
      properties: {
        sessionID: childID,
        messageID: "msg_child_new_summary",
        timestamp: Date.now(),
        reason: "auto",
        interrupted: true,
        committed: false,
        error: "Interrupted",
      },
    },
  })
  await expect(compact).toHaveCount(0)
  await expect(thinking.locator('[data-component="text-shimmer"]')).toBeVisible()
})

test("child retry details and provider errors match the main message presentation", async ({ page }) => {
  const answer = assistant("The original answer is still readable")
  if (answer.type !== "assistant") throw new Error("Expected assistant fixture")
  answer.error = { type: "unknown", message: "Provider refused the request" }
  const { panel, transport } = await open(page, [user, answer])
  await expect(panel.locator(".web-turn-error")).toContainText("Provider refused the request")
  await expect(panel.locator(".web-turn-error")).toHaveCSS("text-align", "start")
  await expect(panel.locator(".web-turn-error")).toHaveCSS("padding-left", "0px")
  await transport.send({
    directory: session().directory,
    payload: {
      type: "session.status",
      properties: {
        sessionID: childID,
        status: { type: "retry", attempt: 2, message: "Provider is temporarily busy", next: Date.now() + 5000 },
      },
    },
  })
  await expect(panel.locator('[data-slot="session-turn-retry"]')).toContainText("Provider is temporarily busy")
  await expect(panel.locator('[data-slot="session-turn-retry-info"]')).toContainText("2")
})

test("background shell notifications in a child are compact cards rather than raw XML", async ({ page }) => {
  const { panel } = await open(page, [
    user,
    assistant("Final report"),
    {
      id: "msg_task_notification_child_parity",
      type: "user",
      text: "<task-notification><task-id>job_child_parity</task-id><task-type>local_bash</task-type><status>completed</status><summary>Evidence check completed</summary></task-notification>",
      time: { created: 4000 },
    },
  ])
  await expect(panel.getByText("Evidence check completed", { exact: true })).toBeVisible()
  await expect(panel).not.toContainText("<task-notification>")
})

test("jumping to the latest child follows streamed text until the reader scrolls upward", async ({ page }) => {
  const text = Array.from({ length: 45 }, (_, i) => `Evidence paragraph ${i}. ${"Verified source. ".repeat(20)}`).join(
    "\n\n",
  )
  const { panel, transport, editor } = await open(page, [user, assistant(text, true)], { busy: true })
  const viewport = panel.locator(".web-workflow-transcript")
  const jump = panel.locator('[data-slot="subagent-jump-to-latest"] button')
  await expect(jump).toBeVisible()
  await jump.click()
  await expect.poll(() => viewport.evaluate((el) => el.scrollHeight - el.clientHeight - el.scrollTop)).toBeLessThan(2)
  const properties = {
    sessionID: childID,
    assistantMessageID: answerID,
    textID: "txt_child_new",
    timestamp: Date.now(),
  }
  await transport.send({ directory: session().directory, payload: { type: "session.next.text.started", properties } })
  await transport.send({
    directory: session().directory,
    payload: {
      type: "session.next.text.delta",
      properties: { ...properties, delta: "\n\nLatest streamed evidence.\n\n".repeat(25) },
    },
  })
  await expect.poll(() => viewport.evaluate((el) => el.scrollHeight - el.clientHeight - el.scrollTop)).toBeLessThan(2)
  await viewport.hover()
  await page.mouse.wheel(0, -600)
  await expect(jump).toBeVisible()
  const before = await viewport.evaluate((el) => el.scrollTop)
  await transport.send({
    directory: session().directory,
    payload: {
      type: "session.next.text.delta",
      properties: { ...properties, delta: "\n\nAdditional evidence stays below.\n\n".repeat(25) },
    },
  })
  await expect.poll(() => viewport.evaluate((el) => el.scrollTop)).toBeCloseTo(before, 0)
  await expect(editor).toHaveText("Parent draft stays intact")
})

test("child tool expansion reveals its bottom and shares the configured message font", async ({ page }) => {
  const answer = assistant(
    Array.from({ length: 8 }, (_, i) => `Evidence paragraph ${i}. ${"Verified source. ".repeat(8)}`).join("\n\n"),
    true,
  )
  if (answer.type !== "assistant") throw new Error("Expected assistant fixture")
  answer.content.push({
    id: "call_child_evidence",
    type: "tool",
    name: "bash",
    provider: { executed: false },
    time: { created: 2100, completed: 2200 },
    state: {
      status: "completed",
      input: { command: "check-evidence" },
      outputPaths: [],
      structured: {},
      content: [{ type: "text", text: Array.from({ length: 60 }, (_, i) => `Evidence line ${i}`).join("\n") }],
    },
  })
  const { panel, editor } = await open(page, [user, answer], { busy: true, fontSize: 20 })
  await page.setViewportSize({ width: 1440, height: 740 })
  const viewport = panel.locator(".web-workflow-transcript")
  await expect(viewport.locator("article").first()).toHaveCSS("font-size", "20px")
  await panel.locator(".web-subagent-work-toggle").click()
  const tool = panel.locator('[data-tool-part-id="call_child_evidence"]')
  const trigger = tool.locator(".web-tool-row").first()
  await expect(trigger).toHaveCSS("font-size", "20px")
  await trigger.click()
  const output = tool.locator(".web-tool-detail")
  await expect(output).toBeVisible()
  await expect
    .poll(async () => {
      const bounds = (await viewport.boundingBox())!
      const body = (await output.boundingBox())!
      return body.y + body.height - bounds.y - bounds.height
    })
    .toBeLessThanOrEqual(-6)
  await expect(editor).toHaveText("Parent draft stays intact")
})

async function open(
  page: Page,
  messages: SessionMessage[],
  options: { busy?: boolean; recap?: string; fontSize?: number } = {},
) {
  const transport = await installSseTransport<unknown>(page, { server: fixture.serverKey })
  const child = {
    ...session(),
    id: childID,
    parentID: sessionID,
    title: "Inspect evidence",
    metadata: options.recap ? { turnRecaps: { [userID]: options.recap } } : {},
  }
  await mockStodexServer(page, {
    directory: session().directory,
    project: fixture.project,
    provider: fixture.provider,
    sessions: [session(), child],
    pageMessages: () => ({ items: [] }),
    sessionStatus: { [sessionID]: { type: "idle" }, [childID]: { type: options.busy ? "busy" : "idle" } },
  })
  await page.route(`**/api/session/${sessionID}/agent-tasks*`, (route) =>
    route.request().method() === "OPTIONS"
      ? route.fallback()
      : route.fulfill({
          headers: { "access-control-allow-origin": "*" },
          json: {
            data: [
              {
                taskID: "task_child_parity",
                childID,
                parentID: sessionID,
                name: "Inspect evidence",
                description: "Inspect child message presentation",
                agent: "general",
                state: "running",
                timeCreated: 1000,
                timeUpdated: 2000,
              },
            ],
          },
        }),
  )
  await page.route(`**/api/session/${childID}/message*`, (route) =>
    route.request().method() === "OPTIONS"
      ? route.fallback()
      : route.fulfill({
          headers: { "access-control-allow-origin": "*" },
          json: { data: messages.toReversed(), cursor: {} },
        }),
  )
  await page.addInitScript((server) => {
    localStorage.setItem("stodex.global.dat:server", JSON.stringify({ list: [server] }))
    localStorage.setItem("stodex.global.dat:language", JSON.stringify({ locale: "en" }))
  }, fixture.serverKey)
  if (options.fontSize)
    await page.addInitScript(
      (size) => localStorage.setItem("settings.v3", JSON.stringify({ appearance: { messageFontSize: size } })),
      options.fontSize,
    )
  await page.setViewportSize({ width: 1440, height: 900 })
  await page.goto(`/server/${base64Encode(fixture.serverKey)}/session/${sessionID}`)
  const editor = page.locator('[data-component="prompt-input"]')
  await editor.fill("Parent draft stays intact")
  await transport.waitForConnection()
  await page.locator('[data-action="subagents-menu"]').click()
  await page.locator('[data-action="subagents-toggle"]').click()
  await page.locator(`button[data-subagent-session-id="${childID}"]`).click()
  const panel = page.locator('[data-component="web-subagent-detail"]')
  await expect(panel.locator(".web-workflow-transcript")).toBeVisible()
  return { panel, editor, transport }
}
