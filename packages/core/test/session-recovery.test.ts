import { describe, expect, test } from "bun:test"
import { DateTime } from "effect"
import { ModelV2 } from "@opencode-ai/core/model"
import { ProviderV2 } from "@opencode-ai/core/provider"
import { SessionMessage } from "@opencode-ai/core/session/message"
import { SessionRecovery } from "@opencode-ai/core/session/recovery"
import { SessionV2 } from "@opencode-ai/core/session"

const timestamp = DateTime.makeUnsafe(0)
const user = SessionMessage.User.make({
  id: SessionMessage.ID.create(),
  type: "user",
  text: "Keep working",
  time: { created: timestamp },
})
const assistant = (finish?: string) =>
  SessionMessage.Assistant.make({
    id: SessionMessage.ID.create(),
    type: "assistant",
    agent: "build",
    model: { id: ModelV2.ID.make("model"), providerID: ProviderV2.ID.make("provider") },
    content: [],
    finish,
    time: { created: timestamp },
  })

describe("SessionRecovery.detectTurnInterruption", () => {
  test("detects an unanswered durable user prompt through trailing system bookkeeping", () => {
    expect(
      SessionRecovery.detectTurnInterruption([
        user,
        SessionMessage.System.make({
          id: SessionMessage.ID.create(),
          type: "system",
          text: "bookkeeping",
          time: { created: timestamp },
        }),
      ]),
    ).toMatchObject({ kind: "interrupted_prompt", message: { id: user.id } })
  })

  test("detects an assistant turn without durable settlement", () => {
    expect(SessionRecovery.detectTurnInterruption([user, assistant()])).toEqual({ kind: "interrupted_turn" })
  })

  test("treats a settled assistant as complete", () => {
    expect(SessionRecovery.detectTurnInterruption([user, assistant("stop")])).toEqual({ kind: "none" })
  })

  test("skips a provider error assistant like Claude's API-error resume filter", () => {
    expect(SessionRecovery.detectTurnInterruption([user, assistant("error")])).toMatchObject({
      kind: "interrupted_prompt",
      message: { id: user.id },
    })
  })

  test("does not recursively recover Claude's synthetic continuation prompt", () => {
    expect(
      SessionRecovery.detectTurnInterruption([
        user,
        SessionMessage.Synthetic.make({
          id: SessionMessage.ID.create(),
          sessionID: SessionV2.ID.make("ses_recovery"),
          type: "synthetic",
          text: SessionRecovery.CONTINUATION_PROMPT,
          metadata: { modelVisible: true, recovery: { type: "interrupted_turn" } },
          time: { created: timestamp },
        }),
      ]),
    ).toEqual({ kind: "none" })
  })
})
