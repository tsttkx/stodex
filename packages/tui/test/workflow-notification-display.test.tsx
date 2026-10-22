import { expect, test } from "bun:test"
import { instances, renderSync, ThemeProvider } from "@anthropic/ink"
import { randomUUID } from "node:crypto"
import { PassThrough } from "node:stream"
import React from "react"
import chalk from "chalk"
import type { Frame } from "../../ink/src/core/frame"
import { cellAt } from "../../ink/src/core/screen"
import type { MessageBundle } from "../src-ink/state"
import { SystemTextMessage } from "../src-claude/components/messages/SystemTextMessage"
import { UserAgentNotificationMessage } from "../src-claude/components/messages/UserAgentNotificationMessage"
import { adaptMessageBundles } from "../src-claude/stodex/message-adapter"
import { ClaudeAppStateProvider } from "../src-claude/stodex/runtime"

const notices = [
  { kind: "permission", event: "requested", status: "running", title: "Workflow 权限 · 待处理" },
  { kind: "permission", event: "answered", status: "completed", title: "Workflow 权限 · 已答复" },
  { kind: "permission", event: "rejected", status: "killed", title: "Workflow 权限 · 已取消 / 拒绝" },
  { kind: "question", event: "cancelled", status: "killed", title: "Workflow 提问 · 已取消 / 拒绝" },
  { kind: "question", event: "answered", status: "completed", title: "Workflow 提问 · 已答复" },
  { kind: "blueprint", event: "published", status: "completed", title: "Workflow 蓝图 · 已发布" },
]

for (const theme of ["dark", "light"] as const) {
  for (const columns of [34, 100]) {
    test.each(notices)(`Workflow uses the native Claude notification at ${columns} columns in ${theme}: $kind $event`, async notice => {
      const body = "Static Workflow：sgnoi-exam2-original\n目录 C:\\Users\\PC\\AppData\\Local\\Temp\\*\n保留 </summary> & <文本>"
      const actual = await renderNotice(<SystemTextMessage addMargin verbose={false} message={{
        type: "system", subtype: "informational", level: "info", uuid: randomUUID(),
        timestamp: new Date(0).toISOString(), content: body,
        workflowInteraction: { kind: notice.kind, event: notice.event, key: "request-1" },
      }} />, columns, theme)
      const reference = await renderNotice(<UserAgentNotificationMessage addMargin param={{ type: "text",
        text: `<task-notification><status>${notice.status}</status><summary>${notice.title}\nStatic Workflow：sgnoi-exam2-original\n目录 C:\\Users\\PC\\AppData\\Local\\Temp\\*\n保留 &lt;/summary&gt; &amp; &lt;文本&gt;</summary></task-notification>`,
      }} />, columns, theme)
      // Keep the native heading and gutter while rendering the body as Markdown.
      expect(actual.text.split("\n")[0]?.trim()).toBe(reference.text.split("\n")[0]?.trim())
      expect(actual.text).toContain("●")
      expect(actual.text).not.toContain("│")
      expect(actual.text.replace(/\s/g, "")).toContain("保留</summary>&<文本>")
      expect(actual.text.replace(/\s/g, "")).toContain("C:\\Users\\PC\\AppData\\Local\\Temp\\*")
      const lines = actual.text.split("\n").filter(line => line.trim())
      expect(lines[0]).toStartWith("● ")
      // Check the visible gutter independently of the reference component:
      // explicit newlines and long wrapped paths must align with the heading.
      expect(lines.length).toBeGreaterThan(3)
      for (const line of lines.slice(1)) expect(line).toStartWith("  ")
    })
  }
}

test("blueprint notification renders a phase table instead of an expanded task dump", async () => {
  const tasks = Array.from({ length: 81 }, (_, i) => `t-${i}: Candidate ${i}（阶段 1）`).join("；")
  const visible = (await renderNotice(<SystemTextMessage addMargin verbose={false} message={{
    type: "system", subtype: "informational", level: "info", uuid: randomUUID(),
    timestamp: new Date(0).toISOString(),
    content: `蓝图已发布：exam3，81 个任务。\n阶段：1. Research\n任务：${tasks}\n执行状态：paused。`,
    workflowInteraction: { kind: "blueprint", event: "published", key: "blueprint-1" },
  }} />, 100, "dark")).text
  expect(visible).toContain("Research")
  expect(visible).toContain("任务数")
  expect(visible).toContain("/workflow")
  expect(visible).not.toContain("Candidate 80")
  for (const line of visible.split("\n").filter(line => line.trim()).slice(1)) expect(line).toStartWith("  ")
})

test("historical shell approval renders a summary without replaying the long script in the chat", async () => {
  const content = `后台任务：Python audit\n已处理操作：bash\n- @'\n${"print('SCRIPT_BODY')\n".repeat(100)}'@ | python -\n权限结果：本次允许。`
  const visible = (await renderNotice(<SystemTextMessage addMargin verbose={false} message={{
    type: "system", subtype: "informational", level: "info", uuid: randomUUID(),
    timestamp: new Date(0).toISOString(), content,
    workflowInteraction: { kind: "permission", event: "answered", key: "long-command" },
  }} />, 100, "dark")).text
  expect(visible).toContain("Python audit")
  expect(visible).toContain("权限结果：本次允许")
  expect(visible).toContain("完整内容见对应子 agent")
  expect(visible).not.toContain("SCRIPT_BODY")
  expect(content).toContain("SCRIPT_BODY")
})

for (const theme of ["dark", "light"] as const) {
  test.each([
    { event: "requested", rgb: theme === "dark" ? "255;193;7" : "150;108;30" },
    { event: "answered", rgb: theme === "dark" ? "78;186;101" : "44;122;57" },
    { event: "rejected", rgb: theme === "dark" ? "255;107;128" : "171;43;63" },
  ])(`Workflow status and field hierarchy use theme colors in ${theme}: $event`, async ({ event, rgb }) => {
    const actual = await renderNotice(<SystemTextMessage addMargin={false} verbose={false} message={{
      type: "system", subtype: "informational", level: "info", uuid: randomUUID(),
      timestamp: new Date(0).toISOString(),
      content: "后台任务: audit:reduce:process-A2\n已处理操作：bash\n权限结果：本次允许。",
      workflowInteraction: { kind: "permission", event, key: "hierarchy" },
    }} />, 100, theme)
    expect(actual.ansi).toContain(`38;2;${rgb}`)
    expect(actual.ansi).toContain(`38;2;${theme === "dark" ? "177;185;249" : "87;105;247"}`)
    expect(actual.ansi).toContain("\u001b[1m")
    expect(actual.text).toContain("audit:reduce:process-A2")
    expect(actual.text).toContain("已处理操作：bash")
    expect(actual.text.split("\n").filter(line => line.trim()).length).toBe(4)
  })
}

test.each(["completed", "failed", "paused", "killed"])(
  "Workflow terminal and pause notices retain their status and Markdown details: %s",
  async status => {
    const actual = await renderNotice(<UserAgentNotificationMessage addMargin={false} param={{
      type: "text",
      text: `<task-notification><task-type>local_workflow</task-type><status>${status}</status><summary>Workflow exam4 ${status}\n**结果**：选中 0 题\n\n| 候选 | 入选 |\n| --- | --- |\n| 12 | 0 |</summary></task-notification>`,
    }} />, 60, "dark")
    expect(actual.text).toContain(`Workflow exam4 ${status}`)
    expect(actual.text).toContain("选中 0 题")
    expect(actual.text).toContain("候选")
    expect(actual.text).not.toContain("**结果**")
    for (const line of actual.text.split("\n").filter(line => line.trim()).slice(1)) expect(line).toStartWith("  ")
  },
)

test("Workflow question code blocks preserve blank lines and supplied Markdown", async () => {
  const actual = await renderNotice(<SystemTextMessage addMargin={false} verbose={false} message={{
    type: "system", subtype: "informational", level: "info", uuid: randomUUID(),
    timestamp: new Date(0).toISOString(),
    content: "### 请确认\n\n```text\nfirst line\n\nsecond line\n```\n\n- 保留选项",
    workflowInteraction: { kind: "question", event: "requested", key: "markdown" },
  }} />, 60, "dark")
  expect(actual.text).toContain("first line")
  expect(actual.text).toContain("second line")
  expect(actual.text).toContain("保留选项")
  expect(actual.text).not.toContain("```")
})

test("Workflow completion labels execution completion without claiming deliverable acceptance", async () => {
  const actual = await renderNotice(<UserAgentNotificationMessage addMargin={false} param={{
    type: "text",
    text: '<task-notification><task-type>local_workflow</task-type><status>completed</status><summary>Workflow "exam4" completed successfully</summary></task-notification>',
  }} />, 100, "dark")
  expect(actual.text).toContain('Workflow "exam4" · 执行已结束')
  expect(actual.text).not.toContain("successfully")
})

const markup = '<｜｜DSML｜｜ calls>\n<｜｜DSML｜｜ invoke name="coordinator_control"><｜｜DSML｜｜ parameter name="action" string="true">resume</｜｜DSML｜｜ parameter></｜｜DSML｜｜ invoke>\n</｜｜DSML｜｜ calls>'

test.each([markup, markup.replaceAll("｜｜", "|"), markup.replaceAll("calls>", "function_calls>")])(
  "legacy DeepSeek text is a visible failure notice, never a replayed or successful tool call",
  async text => {
    const original = history(text)
    const adapted = adaptMessageBundles([original])
    expect(adapted.toolNames).toEqual([])
    expect(adapted.inProgressToolUseIDs.size).toBe(0)
    expect(adapted.messages).toHaveLength(1)
    const notice = adapted.messages[0]
    expect(notice).toMatchObject({
      type: "system", subtype: "informational", level: "warning",
      content: "模型返回了未执行的工具调用（coordinator_control）。这条历史记录没有对应的执行结果，恢复会话不会执行它。",
    })
    expect(original.parts[0]).toMatchObject({ text })
    if (notice?.type !== "system") throw new Error("Missing failure notice")
    const visible = (await renderNotice(<SystemTextMessage message={notice} addMargin={false} verbose={false} />, 100, "dark")).text
    expect(visible.replace(/\s/g, "")).toContain("未执行的工具调用（coordinator_control）")
    expect(visible).not.toContain("DSML")
  },
)

test.each([
  { text: `协议示例：\n${markup}`, model: "deepseek-flash" },
  { text: `\`\`\`xml\n${markup}\n\`\`\``, model: "deepseek-flash" },
  { text: markup, model: "another-model" },
  { text: markup.replace("</｜｜DSML｜｜ calls>", ""), model: "deepseek-flash" },
])("history projection preserves prose, code examples and unrelated models: %j", ({ text, model }) => {
  const adapted = adaptMessageBundles([history(text, model)])
  expect(adapted.messages).toHaveLength(1)
  expect(adapted.messages[0]).toMatchObject({ type: "assistant", message: { content: [{ type: "text", text }] } })
})

test("real recorded tool results remain authoritative beside textual protocol", () => {
  const original = history(markup)
  original.parts.push({
    id: "real-tool", sessionID: "history", messageID: "history", type: "tool",
    tool: "coordinator_control", callID: "real-call",
    state: { status: "completed", input: { action: "resume" }, output: "Resumed", title: "Resume", metadata: {}, time: { start: 1, end: 2 } },
  })
  const adapted = adaptMessageBundles([original])
  expect(JSON.stringify(adapted.messages)).not.toContain("未执行的工具调用")
  expect(adapted.messages.some(message => message.type === "user" && message.toolUseResult)).toBe(true)
})

function history(text: string, model = "deepseek-flash"): MessageBundle {
  return {
    info: {
      id: "history", sessionID: "history", role: "assistant", time: { created: 1, completed: 2 },
      modelID: model, providerID: "provider", finish: "stop",
    } as MessageBundle["info"],
    parts: [{ id: "text", sessionID: "history", messageID: "history", type: "text", text }],
  }
}

async function renderNotice(node: React.ReactNode, columns: number, theme: "dark" | "light") {
  const colorLevel = chalk.level
  chalk.level = 3
  const stdout = Object.assign(new PassThrough(), { columns, rows: 40, isTTY: true })
  const stdin = Object.assign(new PassThrough(), { isTTY: true, setRawMode: () => stdin, ref: () => stdin, unref: () => stdin })
  const chunks: string[] = []
  stdout.on("data", chunk => chunks.push(chunk.toString()))
  const instance = renderSync(<ThemeProvider initialState={theme}><ClaudeAppStateProvider>{node}</ClaudeAppStateProvider></ThemeProvider>, {
    stdout: stdout as unknown as NodeJS.WriteStream, stdin: stdin as unknown as NodeJS.ReadStream, patchConsole: false,
  })
  try {
    await Bun.sleep(30)
    const screen = (instances.get(stdout as unknown as NodeJS.WriteStream) as unknown as { frontFrame: Frame }).frontFrame.screen
    return {
      ansi: chunks.join(""),
      text: Array.from({ length: screen.height }, (_, y) =>
        Array.from({ length: screen.width }, (_, x) => cellAt(screen, x, y)?.char ?? "").join(""),
      ).join("\n"),
    }
  } finally {
    instance.unmount()
    instance.cleanup()
    chalk.level = colorLevel
  }
}
