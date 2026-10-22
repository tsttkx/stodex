import { describe, expect, test } from "bun:test"
import { workflowAgentActivity } from "../src-ink/workflow/activity"
import { agentTiming } from "../src-ccb/workflow/panel/timing"
import type { MessageBundle } from "../src-ink/state"

describe("Workflow execution timing", () => {
  test("unions parallel tools and freezes completed durations", () => {
    const timing = {
      createdAt: 1000,
      startedAt: 3000,
      finishedAt: 12000,
      tools: [
        { start: 4000, end: 8000 },
        { start: 6000, end: 9000 },
        { start: 11000, end: 14000 },
      ],
    }
    expect(agentTiming(timing, 20000)).toEqual({ startup: 2000, run: 9000, tools: 6000 })
    expect(agentTiming(timing, 50000)).toEqual(agentTiming(timing, 20000))
  })

  test("tracks unfinished tools without negative or nonfinite durations", () => {
    expect(
      agentTiming(
        {
          createdAt: 1000,
          startedAt: 2000,
          tools: [{ start: 1000, end: 3000 }, { start: 2500 }, { start: NaN }, { start: 6000, end: 4000 }],
        },
        5000,
      ),
    ).toEqual({ startup: 1000, run: 3000, tools: 3000 })
    expect(agentTiming({ createdAt: 9000, tools: [] }, 5000)).toEqual({ startup: 0, run: undefined, tools: 0 })
    expect(agentTiming(undefined, 5000)).toBeUndefined()
  })

  test("uses permission and actual retry state ahead of generic model activity", () => {
    const input = {
      running: true,
      permission: false,
      history: [],
      status: { type: "retry" as const, attempt: 3, message: "Rate limit", next: 9000 },
    }
    expect(workflowAgentActivity(input).currentActivity).toEqual({ label: "Retry 3: Rate limit", retryAt: 9000 })
    expect(workflowAgentActivity({ ...input, permission: true }).currentActivity).toEqual({
      label: "Waiting for permission",
    })
    expect(workflowAgentActivity({ ...input, running: false }).currentActivity).toBeUndefined()
  })

  test("does not turn a quiet running agent into a fabricated model wait", () => {
    expect(
      workflowAgentActivity({ running: true, permission: false, startedAt: 1000, history: [] }).currentActivity,
    ).toBeUndefined()
    expect(workflowAgentActivity({ running: true, permission: false, history: [] }).currentActivity).toBeUndefined()
    expect(
      workflowAgentActivity({ running: true, permission: false, starting: true, history: [] }).currentActivity,
    ).toEqual({ label: "Waiting for agent startup" })
  })

  test("unchanged transcripts reuse tool timings while live status and new tool results still update", () => {
    const history: MessageBundle[] = [
      {
        info: {
          id: "message",
          role: "assistant",
          sessionID: "child",
          parentID: "user",
          providerID: "provider",
          modelID: "model",
          mode: "assistant",
          agent: "general",
          path: { cwd: "D:/work", root: "D:/work" },
          cost: 0,
          tokens: { input: 1, output: 1, reasoning: 0, cache: { read: 0, write: 0 } },
          time: { created: 1 },
        },
        parts: [
          {
            id: "tool",
            sessionID: "child",
            messageID: "message",
            type: "tool",
            callID: "call",
            tool: "bash",
            state: { status: "running", input: {}, time: { start: 2 } },
          },
        ],
      },
    ]
    const first = workflowAgentActivity({ running: true, permission: false, history })
    const pending = workflowAgentActivity({ running: true, permission: true, history })
    expect(pending.timing?.tools).toBe(first.timing?.tools)
    expect(pending.currentActivity).toEqual({ label: "Waiting for permission" })
    expect(first.timing?.tools).toEqual([{ start: 2 }])
    const completed: MessageBundle[] = [
      {
        ...history[0]!,
        parts: [
          {
            id: "tool",
            sessionID: "child",
            messageID: "message",
            type: "tool",
            callID: "call",
            tool: "bash",
            state: { status: "completed", input: {}, output: "", title: "", metadata: {}, time: { start: 2, end: 9 } },
          },
        ],
      },
    ]
    const next = workflowAgentActivity({ running: false, permission: false, history: completed })
    expect(next.timing?.tools).not.toBe(first.timing?.tools)
    expect(next.timing?.tools).toEqual([{ start: 2, end: 9 }])
    expect(first.timing?.tools).toEqual([{ start: 2 }])
    expect(next.currentActivity).toBeUndefined()
  })
})
