import { expect, test } from "bun:test"
import { updateTurnTiming } from "../src-ink/turn-timing"

const user = (created: number) => ({ info: { role: "user" as const, time: { created } } })
const assistant = (created: number, completed?: number) => ({
  info: { role: "assistant" as const, time: { created, completed } },
})
const first = [user(1791449626553), assistant(1791449633534, 1791449634734)]

test("unselected initial render has no previous clock to read", () => {
  expect(updateTurnTiming(undefined, { sessionID: undefined, busy: false, now: 1000, messages: [] }).startedAt).toBe(
    1000,
  )
})

test("remote admission excludes the completed prior prompt before history hydrates", () => {
  const admitted = updateTurnTiming(undefined, {
    sessionID: "same",
    busy: true,
    now: 1791449686766,
    messages: first,
  })
  expect(admitted.startedAt).toBe(1791449686766)
  expect(admitted.anchored).toBe(false)
  const live = updateTurnTiming(admitted, {
    sessionID: "same",
    busy: true,
    now: 1791449686800,
    messages: first,
    activityStartedAt: 1791449686766,
  })
  const hydrated = updateTurnTiming(live, {
    sessionID: "same",
    busy: true,
    now: 1791449690800,
    messages: [...first, user(1791449686766), assistant(1791449690703)],
    activityStartedAt: 1791449686766,
  })
  const completed = updateTurnTiming(hydrated, {
    sessionID: "same",
    busy: false,
    now: 1791449691900,
    messages: [...first, user(1791449686766), assistant(1791449690703, 1791449691806)],
  })
  expect(1791449691806 - completed.startedAt).toBe(5040)
})

test.each([900, 1100])(
  "a provisional clock follows an authoritative live start in either direction (%s)",
  (started) => {
    const waiting = updateTurnTiming(undefined, {
      sessionID: "same",
      busy: true,
      now: 1000,
      messages: [user(100), assistant(200, 300)],
    })
    const anchored = updateTurnTiming(waiting, {
      sessionID: "same",
      busy: true,
      now: 1200,
      messages: [user(100), assistant(200, 300)],
      activityStartedAt: started,
    })
    expect(anchored.startedAt).toBe(started)
  },
)

test("a late current prompt can backfill a busy cycle that has no live timestamp", () => {
  const waiting = updateTurnTiming(undefined, {
    sessionID: "same",
    busy: true,
    now: 1200,
    messages: [user(100), assistant(200, 300)],
  })
  const hydrated = updateTurnTiming(waiting, {
    sessionID: "same",
    busy: true,
    now: 1300,
    messages: [user(100), assistant(200, 300), user(1000)],
  })
  expect(hydrated.startedAt).toBe(1000)
})

test("ordinary local submission includes prompt-to-provider startup time", () => {
  const started = updateTurnTiming(undefined, {
    sessionID: "local",
    busy: true,
    now: 1791449633534,
    messages: [first[0]!],
    activityStartedAt: 1791449626553,
  })
  const finished = updateTurnTiming(started, {
    sessionID: "local",
    busy: false,
    now: 1791449634734,
    messages: first,
  })
  expect(1791449634734 - finished.startedAt).toBe(8181)
})

test("history arriving with idle can settle a provisional clock before the recap is emitted", () => {
  const waiting = updateTurnTiming(undefined, {
    sessionID: "same",
    busy: true,
    now: 5500,
    messages: [user(1000), assistant(1200, 2000)],
  })
  const completed = updateTurnTiming(waiting, {
    sessionID: "same",
    busy: false,
    now: 10000,
    messages: [user(1000), assistant(1200, 2000), user(5000), assistant(9000, 10000)],
  })
  expect(completed.startedAt).toBe(5000)
})

test("intermediate provider completions and later steer/queue prompts never reset the active timer", () => {
  const started = updateTurnTiming(undefined, {
    sessionID: "multi",
    busy: true,
    now: 1000,
    messages: [user(1000)],
    activityStartedAt: 1000,
  })
  const provider = updateTurnTiming(started, {
    sessionID: "multi",
    busy: true,
    now: 2500,
    messages: [user(1000), assistant(1200, 2000), assistant(2200)],
    activityStartedAt: 1000,
  })
  const steered = updateTurnTiming(provider, {
    sessionID: "multi",
    busy: true,
    now: 3000,
    messages: [user(1000), assistant(1200, 2000), user(2800), assistant(2900)],
    activityStartedAt: 1000,
  })
  const queued = updateTurnTiming(steered, {
    sessionID: "multi",
    busy: true,
    now: 5000,
    messages: [user(1000), assistant(1200, 2000), user(2800), assistant(2900, 4000), user(4500)],
  })
  expect(provider.startedAt).toBe(1000)
  expect(steered.startedAt).toBe(1000)
  expect(queued.startedAt).toBe(1000)
})

test("idle separates successive turns while switching sessions cannot reuse another timer", () => {
  const firstTurn = updateTurnTiming(undefined, {
    sessionID: "same",
    busy: true,
    now: 1000,
    messages: [user(1000)],
  })
  const idle = updateTurnTiming(firstTurn, {
    sessionID: "same",
    busy: false,
    now: 2000,
    messages: [user(1000), assistant(1100, 2000)],
  })
  const next = updateTurnTiming(idle, {
    sessionID: "same",
    busy: true,
    now: 5000,
    messages: [user(1000), assistant(1100, 2000)],
    activityStartedAt: 5000,
  })
  const other = updateTurnTiming(next, {
    sessionID: "other",
    busy: true,
    now: 6000,
    messages: [user(5500)],
    activityStartedAt: 5500,
  })
  expect(next.startedAt).toBe(5000)
  expect(other.startedAt).toBe(5500)
})

test("viewed agents retain their task start through multiple provider messages", () => {
  const started = updateTurnTiming(undefined, {
    sessionID: "child",
    busy: true,
    now: 5000,
    agentStartedAt: 1000,
    activityStartedAt: 4000,
    messages: [user(1200), assistant(2000, 3000), assistant(4500)],
  })
  expect(started.startedAt).toBe(1000)
})

test("invalid timestamp candidates cannot poison the display clock", () => {
  expect(
    updateTurnTiming(undefined, {
      sessionID: "same",
      busy: true,
      now: 1000,
      messages: [user(NaN), assistant(100, NaN)],
      activityStartedAt: Infinity,
      agentStartedAt: NaN,
    }).startedAt,
  ).toBe(1000)
})
