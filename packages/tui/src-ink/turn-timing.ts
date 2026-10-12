export type TurnTiming = {
  sessionID: string | undefined
  busy: boolean
  startedAt: number
  completedBefore: number
  anchored: boolean
}

export function updateTurnTiming(
  previous: TurnTiming | undefined,
  input: {
    sessionID: string | undefined
    busy: boolean
    now: number
    messages: readonly {
      info: { role: "user" | "assistant"; time: { created: number; completed?: number } }
    }[]
    activityStartedAt?: number
    agentStartedAt?: number
  },
): TurnTiming {
  const fresh = !previous?.busy || previous.sessionID !== input.sessionID
  const completedBefore = fresh
    ? (input.messages.findLast(
        (message) => message.info.role === "assistant" && Number.isFinite(message.info.time.completed),
      )?.info.time.completed ?? -Infinity)
    : previous!.completedBefore
  const user = input.messages.findLast((message) => message.info.role === "user")
  // Admission can make the CLI busy before an external client's prompt arrives
  // in history. A prompt from a completed turn must not start this turn's timer.
  const candidates = [
    user && user.info.time.created > completedBefore ? user.info.time.created : undefined,
    input.activityStartedAt,
    input.agentStartedAt,
  ].filter((value): value is number => value !== undefined && Number.isFinite(value))
  const candidate = candidates.length ? Math.min(...candidates) : undefined
  const startedAt =
    fresh || !previous?.anchored
      ? (candidate ?? (fresh ? input.now : previous!.startedAt))
      : Math.min(previous.startedAt, candidate ?? previous.startedAt)
  if (!input.busy) {
    return {
      sessionID: input.sessionID,
      busy: false,
      startedAt:
        previous && previous.sessionID === input.sessionID
          ? previous.busy
            ? startedAt
            : previous.startedAt
          : input.now,
      completedBefore,
      anchored: false,
    }
  }
  return {
    sessionID: input.sessionID,
    busy: true,
    startedAt,
    completedBefore,
    anchored: candidate !== undefined || (!fresh && previous?.anchored === true),
  }
}
