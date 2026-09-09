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

test("MCP inspection boundary preserves real tools, parameters, annotations and config sources", () => {
  const input = { algo: { status: "connected", scope: "project", configPath: "D:\\workspace\\stodex.json", capabilities: ["tools"], tools: [{
    name: "search_cf", fullName: "algo_search_cf", description: "Search problems",
    inputSchema: { type: "object", properties: { rating: { type: "integer" } }, required: ["rating"] },
    annotations: { readOnlyHint: true, destructiveHint: false },
  }] } }
  expect(normalizeMcpStatuses(input)).toEqual(input)
})
