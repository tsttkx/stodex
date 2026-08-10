import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import { SessionID } from "../../src/session/schema"
import type { TaskPromptOps } from "../../src/tool/task"
import { isStaticWorkflowLabel, notifyDynamicWorkflowMainAgent } from "../../src/tool/workflow"

describe("tool.workflow routing", () => {
  test("rejects labels that explicitly identify a Static Workflow", () => {
    expect(isStaticWorkflowLabel("static 审阅 D:/ts3")).toBe(true)
    expect(isStaticWorkflowLabel("Static Workflow: review project")).toBe(true)
    expect(isStaticWorkflowLabel("静态工作流：审阅项目")).toBe(true)
  })

  test("keeps ordinary Dynamic Workflow names available", () => {
    expect(isStaticWorkflowLabel("dynamic 审阅 D:/ts3")).toBe(false)
    expect(isStaticWorkflowLabel("static-analysis")).toBe(false)
    expect(isStaticWorkflowLabel("review-ts3-static")).toBe(false)
  })

  test("injects a synthetic completion notification and wakes the current main agent", async () => {
    const seen: unknown[] = []
    await Effect.runPromise(
      notifyDynamicWorkflowMainAgent({
        sessions: {
          get: () => Effect.succeed({ agent: "plan" }),
        } as never,
        ops: {
          prompt: (input: Parameters<TaskPromptOps["prompt"]>[0]) => {
            seen.push(input)
            return Effect.succeed({})
          },
        } as never,
        sessionID: SessionID.make("ses_main"),
        agent: "general",
        message: "<task-notification>done</task-notification>",
      }),
    )

    expect(seen).toEqual([
      {
        sessionID: "ses_main",
        agent: "plan",
        parts: [
          {
            type: "text",
            synthetic: true,
            text: "<task-notification>done</task-notification>",
          },
        ],
      },
    ])
    expect(seen[0]).not.toHaveProperty("noReply")
  })
})
