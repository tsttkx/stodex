import { describe, expect, test } from "bun:test"
import { trackDispatchFailure } from "../../src/tool/coordinator-reactor"

describe("coordinator reactor dispatch failures", () => {
  test("persists the first and third repeat, then throttles until 30 seconds", () => {
    const first = trackDispatchFailure(undefined, "same-error", 1_000)
    expect(first).toEqual({
      state: { fingerprint: "same-error", count: 1, recorded_at: 1_000 },
      should_record: true,
    })

    const second = trackDispatchFailure(first.state, "same-error", 2_000)
    expect(second.state).toEqual({ fingerprint: "same-error", count: 2, recorded_at: 1_000 })
    expect(second.should_record).toBe(false)

    const third = trackDispatchFailure(second.state, "same-error", 3_000)
    expect(third.state).toEqual({ fingerprint: "same-error", count: 3, recorded_at: 3_000 })
    expect(third.should_record).toBe(true)

    const sustained = trackDispatchFailure(third.state, "same-error", 33_000)
    expect(sustained.state).toEqual({ fingerprint: "same-error", count: 4, recorded_at: 33_000 })
    expect(sustained.should_record).toBe(true)
  })

  test("starts a new incident when the error fingerprint changes", () => {
    const changed = trackDispatchFailure(
      { fingerprint: "old-error", count: 8, recorded_at: 20_000 },
      "new-error",
      21_000,
    )
    expect(changed).toEqual({
      state: { fingerprint: "new-error", count: 1, recorded_at: 21_000 },
      should_record: true,
    })
  })
})
