import { expect, test } from "bun:test"
import type { MessageBundle } from "../src-ink/state"
import { agentProgressTokens, workflowContextTokens } from "../src-ink/workflow/usage"
import { formatTokenCount } from "../src-ink/workflow/status"

function assistant(
  id: string,
  tokens: { input: number; output: number; reasoning: number; read: number; write: number },
  usageKnown?: boolean,
) {
  return {
    info: {
      id,
      role: "assistant",
      sessionID: "session",
      time: { created: 1 },
      parentID: "user",
      modelID: "model",
      providerID: "provider",
      mode: "assistant",
      agent: "general",
      path: { cwd: "D:/work", root: "D:/work" },
      cost: 0,
      tokens: {
        input: tokens.input,
        output: tokens.output,
        reasoning: tokens.reasoning,
        cache: { read: tokens.read, write: tokens.write },
      },
      usageKnown,
    },
    parts: [],
  } as unknown as MessageBundle
}

test("Agent progress follows Claude Code's latest-input and cumulative-output accounting", () => {
  const messages = [
    assistant("first", { input: 300, output: 80, reasoning: 20, read: 600, write: 100 }, true),
    assistant("second", { input: 400, output: 70, reasoning: 10, read: 900, write: 200 }, true),
    assistant("placeholder", { input: 10_000, output: 10_000, reasoning: 0, read: 0, write: 0 }, false),
  ]

  expect(agentProgressTokens(messages)).toBe(1_680)
  expect(workflowContextTokens(messages)).toBe(1_580)
})

test("a known zero response remains the final completed usage snapshot", () => {
  const messages = [
    assistant("legacy", { input: 100, output: 20, reasoning: 0, read: 30, write: 10 }),
    assistant("zero", { input: 0, output: 0, reasoning: 0, read: 0, write: 0 }, true),
  ]

  expect(agentProgressTokens(messages)).toBe(20)
  expect(workflowContextTokens(messages)).toBe(0)
})

test.each([
  [undefined, "0"],
  [0, "0"],
  [999, "999"],
  [1_000, "1.0k"],
  [999_949, "999.9k"],
  [999_950, "1.0m"],
  [1_000_000, "1.0m"],
  [1_810_600, "1.8m"],
  [1_000_000_000, "1.0b"],
] as const)("Workflow token count %s displays as %s", (value, expected) => {
  expect(formatTokenCount(value)).toBe(expected)
})
