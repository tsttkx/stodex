import { expect, test } from "bun:test"
import type { ToolPart } from "@stodex-ai/sdk/v2"
import { webActivityKind, webAgentActivity, webAgentNotice, webComputerProcess, webComputerStep } from "./web-activity"
import { asyncTaskTool } from "@/context/session-v2-tool.fixture"
import { adaptSessionMessages } from "@/context/session-v2-messages"

test("activity icons distinguish terminal, edits, browsing and mixed tools", () => {
  expect(["bash", "edit", "websearch", "mcp__browser__click", "read", "custom_tool"].map(webActivityKind)).toEqual([
    "terminal",
    "edit",
    "preview",
    "preview",
    "read",
    "activity",
  ])
})

test("computer-control batches keep one heading across skill setup, retries, captures and helper calls", () => {
  const tool = (name: string, input = {}): ToolPart => ({
    id: name, messageID: "assistant", sessionID: "session", callID: name, type: "tool", tool: name,
    state: { status: "pending", input, raw: "" },
  })
  const skill = tool("skill", { name: "computer-control" })
  const list = tool("computer-control_list_windows")
  const move = tool("mcp__computer-control__move_pointer")
  const retry = { ...move, state: { status: "error", input: {}, error: "Pointer movement interrupted.", time: { start: 1, end: 2 } } } as const
  const capture = tool("computer-control_capture_window")
  const wait = tool("bash", { command: "Start-Sleep -Milliseconds 800" })
  const batch = [skill, list, retry, wait, move, capture]
  expect(batch.every((_, i) => webComputerProcess(batch.slice(0, i + 1)))).toBe(true)
  expect(webComputerProcess([list, move, capture])).toBe(true)
  expect(webComputerStep(retry)).toBe("web.activity.computer.move")
  expect(webComputerStep(tool("mcp__computer_control__inspect_window"))).toBe("web.activity.computer.inspect")
  expect(webActivityKind(capture.tool)).toBe("computer")
  expect(webComputerProcess([tool("read"), list])).toBe(false)
  expect(webComputerProcess([tool("skill", { name: "browser-control" }), tool("bash")])).toBe(false)
  expect(webComputerProcess([])).toBe(false)
  expect(webComputerStep(tool("mcp__other__computer-control_click_control"))).toBeUndefined()
})

test("an admitted asynchronous agent is started, never falsely completed", () => {
  const [message] = adaptSessionMessages(
    [
      {
        id: "agent",
        type: "assistant",
        agent: "general",
        model: { providerID: "stodex", id: "test" },
        time: { created: 1, completed: 2 },
        finish: "stop",
        content: [asyncTaskTool],
      },
    ],
    undefined,
  )
  const part = message.parts[0]
  expect(webAgentActivity(part)?.status).toBe("started")
  if (part.type !== "tool" || part.state.status !== "completed") throw new Error("Expected completed tool")
  expect(
    webAgentActivity({ ...part, state: { ...part.state, metadata: { ...part.state.metadata, status: "completed" } } })
      ?.status,
  ).toBe("completed")
  expect(webAgentActivity({ ...part, state: { ...part.state, metadata: {} } })).toBeUndefined()
  expect(webAgentActivity({ ...part, tool: "workflow" })).toBeUndefined()
})

test("agent identity is parsed only from a recognized task notification", () => {
  expect(webAgentNotice(undefined)).toBeUndefined()
  expect(
    webAgentNotice({
      partID: "part",
      status: "completed",
      summary: 'Agent "Review" completed',
      text: "<task-notification><task-id>task_review</task-id></task-notification>",
    }),
  ).toEqual({ id: "task_review", name: "Review" })
  expect(
    webAgentNotice({
      partID: "part",
      status: "completed",
      summary: 'Agent "Review" completed',
      text: "<task-notification><task-id>run_review</task-id><task-type>local_workflow</task-type></task-notification>",
    }),
  ).toBeUndefined()
})
