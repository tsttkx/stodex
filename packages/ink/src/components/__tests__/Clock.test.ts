import { expect, test } from "bun:test"
import { createClock } from "../ClockContext"

test("passive subscriber churn does not postpone animation ticks", async () => {
  const clock = createClock(20)
  const ticks: number[] = []
  const stop = clock.subscribe(() => ticks.push(clock.now()), true)
  try {
    for (let index = 0; index < 30; index++) {
      const unsubscribe = clock.subscribe(() => {}, false)
      await Bun.sleep(5)
      unsubscribe()
    }
    expect(ticks.length).toBeGreaterThan(0)
  } finally {
    stop()
  }
})

test("resuming an animation does not return a timestamp older than the paused clock", async () => {
  const clock = createClock(5)
  const first = Promise.withResolvers<void>()
  const stop = clock.subscribe(() => first.resolve(), true)
  await first.promise
  stop()
  await Bun.sleep(25)
  const paused = clock.now()
  const resume = clock.subscribe(() => {}, true)
  try {
    expect(clock.now()).toBeGreaterThanOrEqual(paused)
  } finally {
    resume()
  }
})

test("interval changes take effect and passive subscribers cannot keep the clock alive", async () => {
  const clock = createClock(10_000)
  const first = Promise.withResolvers<void>()
  const ticks: number[] = []
  const passive = clock.subscribe(() => ticks.push(clock.now()), false)
  const stop = clock.subscribe(() => first.resolve(), true)
  clock.setTickInterval(5)
  await first.promise
  stop()
  const count = ticks.length
  await Bun.sleep(25)
  expect(count).toBeGreaterThan(0)
  expect(ticks).toHaveLength(count)
  passive()
})
