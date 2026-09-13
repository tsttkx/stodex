import { describe, expect, test } from "bun:test"
import { workflowAgentActivity } from "../src-ink/workflow/activity"
import { agentTiming } from "../src-ccb/workflow/panel/timing"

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
})
