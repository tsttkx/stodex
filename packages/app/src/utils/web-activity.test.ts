import { expect, test } from "bun:test"
import { webActivityKind, webAgentActivity, webAgentNotice } from "./web-activity"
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
