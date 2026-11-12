import { describe, expect, test } from "bun:test"
import { contextComposition } from "./web-context-composition"

describe("context popover composition", () => {
  test("groups the actual report without counting deferred tools, reserved space or unused capacity", () => {
    const rows = contextComposition({
      rawMaxTokens: 600_000,
      categories: [
        { name: "System prompt", tokens: 7000, color: "promptBorder" },
        { name: "Memory files", tokens: 200, color: "claude" },
        { name: "System tools", tokens: 25000, color: "inactive" },
        { name: "Custom agents", tokens: 800, color: "permission" },
        { name: "Messages", tokens: 168500, color: "purple_FOR_SUBAGENTS_ONLY" },
        { name: "Skills", tokens: 2400, color: "warning" },
        { name: "MCP tools (deferred)", tokens: 40000, color: "inactive", isDeferred: true },
        { name: "Autocompact buffer", tokens: 10000, color: "inactive" },
        { name: "Free space", tokens: 386100, color: "promptBorder" },
      ],
    })
    expect(rows.map((row) => row.tokens)).toEqual([7200, 25800, 168500, 0, 2400])
    expect(rows.reduce((sum, row) => sum + row.tokens, 0)).toBe(203900)
    expect(rows[0].width).toBeCloseTo(1.2)
  })
  test("does not invent category splits or divide by an unknown capacity", () => {
    const rows = contextComposition({
      rawMaxTokens: 0,
      categories: [{ name: "System prompt & tools", tokens: 3456, color: "inactive" }],
    })
    expect(rows.at(-1)).toMatchObject({ key: "other", tokens: 3456, width: 0 })
    expect(rows.every((row) => Number.isFinite(row.width))).toBe(true)
  })
})
