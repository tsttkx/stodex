import { expect, test } from "bun:test"
import { normalizeMcpStatuses } from "../src-ink/claude-mcp-panel"

test("Claude MCP status boundary keeps valid server states and errors", () => {
  expect(normalizeMcpStatuses({
    local: { status: "connected" },
    broken: { status: "failed", error: "timeout" },
    malformed: { status: 42 },
    invalid: null,
  })).toEqual({
    local: { status: "connected" },
    broken: { status: "failed", error: "timeout" },
  })
})
