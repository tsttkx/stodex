import { describe, expect, test } from "bun:test"
import { formatSessionCost, type SessionCostRecord } from "@stodex-ai/schema/session-cost"

const session = { time: { created: 1_000, updated: 70_000 }, summary: { additions: 3, deletions: 1 } }
const turn: SessionCostRecord = {
  providerID: "one",
  modelID: "shared",
  cost: 0.5,
  tokens: { input: 10, output: 20, reasoning: 0, cache: { read: 30, write: 40 } },
  time: { created: 1_000, completed: 3_000 },
}

describe("full recorded session cost", () => {
  test("keeps provider/model identity and all CLI output sections", () => {
    const output = formatSessionCost([turn, { ...turn, providerID: "two", cost: 0.25 }], session)
    expect(output).toContain("Total cost:            $0.7500")
    expect(output).toContain("Total duration (API):  4s")
    expect(output).toContain("Total duration (wall): 1m 9s")
    expect(output).toContain("3 lines added, 1 line removed")
    expect(output).toContain("one/shared:")
    expect(output).toContain("two/shared:")
    expect(output).toContain("10 input, 20 output, 30 cache read, 40 cache write")
  })

  test("reports missing and explicitly unknown measurements without pretending they are zero", () => {
    const output = formatSessionCost(
      [
        turn,
        {
          ...turn,
          costKnown: false,
          usageKnown: false,
          time: { created: 3_000 },
        },
      ],
      { time: session.time },
    )
    expect(output).toContain("$0.5000 recorded (1 unrecorded turn)")
    expect(output).toContain("2s recorded (1 unrecorded turn)")
    expect(output).toContain("10 recorded (1 unrecorded turn) input")
    expect(output).toContain("Total code changes:    not recorded")
    expect(output).not.toContain("$1.0000")
  })

  test("does not count missing values or invalid numbers as reported cost", () => {
    const output = formatSessionCost(
      [{ ...turn, cost: undefined, tokens: undefined, time: { created: 3_000, completed: 2_000 } }],
      session,
    )
    expect(output).toContain("Total cost:            not recorded")
    expect(output).toContain("Total duration (API):  not recorded")
    expect(output).toContain("not recorded input")
    expect(output).not.toContain("$0.0000")
    expect(formatSessionCost([{ ...turn, cost: Number.NaN }], session)).toContain("Total cost:            not recorded")
  })

  test("aggregates a complete large history and allows genuine recorded zero", () => {
    const output = formatSessionCost(
      Array.from({ length: 201 }, () => turn),
      session,
    )
    expect(output).toContain("Total cost:            $100.5000")
    expect(output).toContain("2,010 input")
    expect(formatSessionCost([{ ...turn, cost: 0 }], session)).toContain("Total cost:            $0.0000")
    expect(formatSessionCost([], session)).toContain("No model usage recorded")
  })
})
