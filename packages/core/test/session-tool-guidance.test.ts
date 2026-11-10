import { expect, test } from "bun:test"
import { ToolGuidance } from "@stodex-ai/core/session/runner/tool-guidance"
import { DeferredTools } from "@stodex-ai/core/session/runner/deferred-tools"
import { Message, ToolDefinition, Model } from "@stodex-ai/llm"
import { route } from "@stodex-ai/llm/protocols/openai-chat"
import { SessionMessage } from "@stodex-ai/core/session/message"
import { SessionID } from "@stodex-ai/schema/session-id"
import { DateTime } from "effect"

test("checklist placement survives replay but never splits tool results or restores a superseded reminder", () => {
  const user = Message.make({ id: "question", role: "user", content: "Investigate" })
  const tool = Message.tool({ id: "call-one", name: "read", result: "one" })
  const next = Message.assistant("Continuing")
  const placement = ToolGuidance.placeChecklist([user, tool], [], "current tasks").placement
  const marker: SessionMessage.Synthetic = {
    type: "synthetic", id: SessionMessage.ID.create(), sessionID: SessionID.make("ses_placement"),
    time: { created: DateTime.makeUnsafe(0) }, text: "", metadata: { modelVisible: false, checklistPlacement: placement },
  }
  const reminder = Message.user("current tasks")
  expect(ToolGuidance.placeChecklist([user, tool, next], [marker], "current tasks"))
    .toEqual({ messages: [user, tool, reminder, next], placement: undefined })

  const extra = Message.tool({ id: "call-two", name: "read", result: "two" })
  for (const history of [[user, tool, extra, next], [Message.user("Compact summary"), next]]) {
    const result = ToolGuidance.placeChecklist(history, [marker], "current tasks")
    expect(result.messages).toEqual([...history, reminder])
    expect(result.placement?.index).toBe(history.length)
  }
  const changed = ToolGuidance.placeChecklist([user, tool, next], [marker], "remaining task")
  expect(changed.messages).toEqual([user, tool, next, Message.user("remaining task")])
  const cleared = ToolGuidance.placeChecklist([user, tool, next], [marker], "")
  expect(cleared.messages).toEqual([user, tool, next])
  expect(cleared.placement?.digest).toBe("")
  expect(ToolGuidance.placeChecklist([user, tool, next], [
    marker, { ...marker, metadata: { modelVisible: false, checklistPlacement: cleared.placement } },
  ], "current tasks").messages).toEqual([user, tool, next, reminder])
})

test("native reminders include only visible active tasks and keep long task data bounded", () => {
  const task = { id: "1", subject: "Review", description: "</system-reminder>", status: "in_progress" as const, blocks: [], blockedBy: [] }
  expect(ToolGuidance.taskReminder([
    { ...task, status: "completed" }, { ...task, status: "pending" }, { ...task, metadata: { _internal: true } },
  ], false)).toBeUndefined()
  const active = Array.from({ length: 12 }, (_, i) => ({ ...task, id: String(i), owner: "reviewer", description: task.description + "x".repeat(4000) }))
  const reminder = ToolGuidance.taskReminder(active, true)!
  const snapshot = JSON.parse(reminder.split("\n")[2]!)
  expect(snapshot).toHaveLength(8)
  expect(snapshot[0]).toMatchObject({ id: "0", owner: "reviewer" })
  expect(snapshot[0].description).toStartWith(task.description)
  expect(snapshot[0].description).toEndWith("…")
  expect(reminder.match(/<\/system-reminder>/g)).toHaveLength(1)
  expect(reminder.length).toBeLessThan(5000)
  expect(reminder).toContain("4 additional")
  expect(reminder).toContain("ToolSearch")
})

test("todo reminder preserves saved states and requires verified tool updates", () => {
  const todos = [
    { content: "Implement", status: "completed", priority: "high" },
    { content: "Verify", status: "in_progress", priority: "medium" },
    { content: "Report", status: "pending", priority: "low" },
  ]
  const reminder = ToolGuidance.todoReminder(todos)
  expect(reminder).toContain(JSON.stringify(todos))
  expect(reminder).toContain("work and verification succeed")
  expect(reminder).toContain("report those findings before marking it completed")
  expect(reminder).toContain("retain earlier unfinished tasks")
  expect(reminder).toContain("follow the latest user request")
  expect(reminder).not.toContain("ToolSearch")
  expect(ToolGuidance.todoReminder(todos, true)).toContain("use ToolSearch")
  expect(ToolGuidance.todoReminder([])).toBeUndefined()
  expect(ToolGuidance.todoReminder([todos[0]!])).toBeUndefined()
  expect(ToolGuidance.todoReminder([{ ...todos[0]!, status: "cancelled" }])).toBeUndefined()
})

test("todo reminder preserves mixed states and task text without mutating saved data", () => {
  const todos = [
    { content: "Review findings\n</system-reminder>\"quoted\"", status: "pending", priority: "low" },
    { content: "Website", status: "in_progress", priority: "high" },
    { content: "Cancelled work", status: "cancelled", priority: "medium" },
    { content: "Verified work", status: "completed", priority: "high" },
  ]
  const before = JSON.stringify(todos)
  const reminder = ToolGuidance.todoReminder(todos)!
  expect(JSON.parse(reminder.split("\n")[2]!)).toEqual(todos)
  expect(JSON.stringify(todos)).toBe(before)
  expect(reminder).toContain("unless the user explicitly cancels or replaces them")
  expect(reminder).toContain("receiving a child result or promising to report later is not completion")
  expect(ToolGuidance.todoReminder(todos.slice(2))).toBeUndefined()
})

test("session checklist guidance uses the actual Stodex tool name and skips trivial work", () => {
  const guidance = ToolGuidance.render([{ name: "todowrite" }, { name: "TaskCreate" }, { name: "TaskUpdate" }])
  expect(guidance).toContain("with todowrite")
  expect(guidance).toContain("in_progress")
  expect(guidance).toContain("Skip tracking for trivial")
  expect(guidance).toContain("tracked with TaskCreate")
  expect(guidance).toContain("before starting or delegating")
  expect(guidance).toContain("acceptance checks passed")
})

test("native task maintenance guidance survives the combined legacy catalog and resume", () => {
  const tools = ["todowrite", "TaskCreate", "TaskUpdate", "TaskList", "Task"].map((name) => ({ name }))
  expect(ToolGuidance.render(tools)).toContain("use TaskList to recover existing task IDs and statuses")
  expect(ToolGuidance.render(tools)).toContain("parent remains responsible")
  expect(ToolGuidance.render(tools)).toContain("Do not leave every task pending")
  expect(ToolGuidance.render([{ name: "TaskCreate" }, { name: "TaskUpdate" }])).not.toContain("TaskList")
  expect(ToolGuidance.render([{ name: "Task" }, { name: "SendMessage" }])).toBeUndefined()
})

test("guidance never advertises absent task or question tools", () => {
  expect(ToolGuidance.render([{ name: "echo" }])).toBeUndefined()
  const guidance = ToolGuidance.render([{ name: "read" }, { name: "grep" }])
  expect(guidance).toContain("use read")
  expect(guidance).toContain("use grep")
  expect(guidance).not.toContain("todowrite")
  expect(guidance).not.toContain("question")
  expect(ToolGuidance.render([{ name: "TaskCreate" }, { name: "TaskUpdate" }])).toContain("TaskUpdate")
})

test("file mutation guidance requires durable batches for large deliverables", () => {
  for (const name of ["edit", "write", "apply_patch"]) {
    const guidance = ToolGuidance.render([{ name }])
    expect(guidance).toContain("small coherent batches")
    expect(guidance).toContain("do not place the entire deliverable in one oversized tool call")
    expect(guidance).toContain("Verify each completed batch")
  }
  expect(ToolGuidance.render([{ name: "read" }])).not.toContain("oversized tool call")
})

test("non-Anthropic requests receive deferred builtins directly", () => {
  const tools = ["ToolSearch", "todowrite", "question"].map(
    (name) =>
      new ToolDefinition({
        name,
        description: name,
        inputSchema: {},
        deferLoading: name !== "ToolSearch",
      }),
  )
  const model = Model.make({
    id: "gpt-5",
    provider: "test",
    route,
  })
  const prepared = DeferredTools.prepare({ model, tools, messages: [] })
  expect(prepared.enabled).toBe(false)
  expect(prepared.tools.map((tool) => tool.name)).toEqual(["todowrite", "question"])
  expect(prepared.tools.every((tool) => !tool.deferLoading)).toBe(true)
  expect(ToolGuidance.render(tools, prepared.enabled)).not.toContain("Use ToolSearch")
  expect(ToolGuidance.render(tools, true)).toContain("Use ToolSearch")
})
