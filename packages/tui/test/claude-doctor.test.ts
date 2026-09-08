import { expect, test } from "bun:test"
import { analyzeDoctorContext, detectUnreachablePermissionRules } from "../src-ink/claude-doctor"
import type { ContextData } from "../src-ink/context/types"

test("doctor context warnings preserve the Claude memory and agent thresholds", () => {
  expect(
    analyzeDoctorContext(
      context({
        memoryFiles: [{ path: "CLAUDE.md", type: "Project", tokens: 10_000, characters: 40_000 }],
        agents: [{ agentType: "reviewer", source: "project", tokens: 15_000 }],
      }),
    ),
  ).toMatchObject({ memory: null, agents: null })

  const warnings = analyzeDoctorContext(
    context({
      memoryFiles: [{ path: "CLAUDE.md", type: "Project", tokens: 10_001, characters: 40_001 }],
      agents: [
        { agentType: "reviewer", source: "project", tokens: 10_000 },
        { agentType: "explore", source: "user", tokens: 5_001 },
      ],
    }),
  )

  expect(warnings.memory?.message).toContain("40,001 chars > 40,000")
  expect(warnings.memory?.details).toEqual(["CLAUDE.md: 40,001 chars"])
  expect(warnings.agents?.message).toContain("15,001 tokens > 15,000")
  expect(warnings.agents?.details).toEqual([
    "reviewer: ~10,000 tokens",
    "explore: ~5,001 tokens",
  ])
})

test("doctor context warnings preserve the Claude MCP threshold and group tools by server", () => {
  expect(
    analyzeDoctorContext(
      context({ mcpTools: [{ name: "exact", serverName: "alpha", tokens: 25_000 }] }),
    ).mcp,
  ).toBeNull()

  const warning = analyzeDoctorContext(
    context({
      mcpTools: [
        { name: "search", serverName: "alpha", tokens: 12_000 },
        { name: "fetch", serverName: "alpha", tokens: 8_001 },
        { name: "lookup", serverName: "beta", tokens: 5_000 },
      ],
    }),
  ).mcp

  expect(warning?.message).toContain("25,001 tokens > 25,000")
  expect(warning?.details).toEqual([
    "alpha: 2 tools (~20,001 tokens)",
    "beta: 1 tools (~5,000 tokens)",
  ])
})

test("doctor unreachable permission diagnostics give deny rules priority over ask rules", () => {
  const warning = detectUnreachablePermissionRules([
    { source: "projectSettings", permission: { bash: { "*": "ask" } } },
    { source: "localSettings", permission: { bash: { "*": "deny" } } },
    { source: "userSettings", permission: { bash: { "bun test": "allow" } } },
  ])

  expect(warning?.message).toBe("1 unreachable permission rule detected")
  expect(warning?.details[0]).toContain('bash(bun test): Blocked by "bash" deny rule (from local settings)')
  expect(warning?.details[1]).toContain('Remove the "bash" deny rule from local settings')
})

function context(overrides: Partial<ContextData>): ContextData {
  return {
    categories: [],
    totalTokens: 0,
    maxTokens: 128_000,
    rawMaxTokens: 128_000,
    percentage: 0,
    gridRows: [],
    model: "test",
    memoryFiles: [],
    mcpTools: [],
    agents: [],
    isAutoCompactEnabled: true,
    apiUsage: null,
    ...overrides,
  }
}
