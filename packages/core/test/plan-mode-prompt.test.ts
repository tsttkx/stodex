import { describe, expect, test } from "bun:test"
import { PlanModePrompt } from "@opencode-ai/core/session/plan-mode-prompt"
import { SessionMessage } from "@opencode-ai/core/session/message"
import { SessionSchema } from "@opencode-ai/core/session/schema"
import { DateTime } from "effect"

const sessionID = SessionSchema.ID.make("ses_plan_mode_prompt")

const user = (index: number) =>
  SessionMessage.User.make({
    id: SessionMessage.ID.make(`msg_user_${index}`),
    type: "user",
    text: `Turn ${index}`,
    files: [],
    agents: [],
    time: { created: DateTime.makeUnsafe(index) },
  })

const synthetic = (index: number, value: PlanModePrompt.Reminder) =>
  SessionMessage.Synthetic.make({
    id: SessionMessage.ID.make(`msg_synthetic_${index}`),
    sessionID,
    type: "synthetic",
    text: value.text,
    metadata: value.metadata,
    time: { created: DateTime.makeUnsafe(index) },
  })

describe("PlanModePrompt", () => {
  test("uses Claude's five-turn throttle and full reminder cadence", () => {
    const messages: SessionMessage.Message[] = []
    const reminderTypes: string[] = []
    for (let index = 0; index <= 25; index++) {
      messages.push(user(index))
      const reminders = PlanModePrompt.prepare({
        messages,
        agent: "plan",
        path: "/project/.stodex/plans/session.md",
        exists: false,
      })
      for (const value of reminders) {
        const planMode = value.metadata.planMode
        if (planMode.type === "plan_mode") reminderTypes.push(planMode.reminderType)
        messages.push(synthetic(index, value))
      }
    }

    expect(reminderTypes).toEqual(["full", "sparse", "sparse", "sparse", "sparse", "full"])
  })

  test("emits exit and reentry reminders once around the Stodex agent switch", () => {
    const first = PlanModePrompt.prepare({
      messages: [user(0)],
      agent: "plan",
      path: "/project/.stodex/plans/session.md",
      exists: false,
    })[0]!
    const messages: SessionMessage.Message[] = [user(0), synthetic(1, first)]
    const exit = PlanModePrompt.prepare({
      messages,
      agent: "build",
      path: "/project/.stodex/plans/session.md",
      exists: true,
    })
    expect(exit.map((value) => value.metadata.planMode.type)).toEqual(["plan_mode_exit"])
    expect(exit[0]?.text).toContain("## Exited Plan Mode")
    messages.push(synthetic(2, exit[0]!))
    expect(
      PlanModePrompt.prepare({
        messages,
        agent: "build",
        path: "/project/.stodex/plans/session.md",
        exists: true,
      }),
    ).toEqual([])

    for (let index = 1; index <= 5; index++) messages.push(user(index))
    const reentry = PlanModePrompt.prepare({
      messages,
      agent: "plan",
      path: "/project/.stodex/plans/session.md",
      exists: true,
    })
    expect(reentry.map((value) => value.metadata.planMode.type)).toEqual(["plan_mode_reentry", "plan_mode"])
    expect(reentry[0]?.text).toContain("## Re-entering Plan Mode")
    expect(reentry[1]?.metadata.planMode).toMatchObject({ type: "plan_mode", reminderType: "full" })
    reentry.forEach((value, index) => messages.push(synthetic(index + 10, value)))
    expect(
      PlanModePrompt.prepare({
        messages,
        agent: "plan",
        path: "/project/.stodex/plans/session.md",
        exists: true,
      }),
    ).toEqual([])
  })
})
