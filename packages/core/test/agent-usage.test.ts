import { expect, test } from "bun:test"
import { AgentUsage } from "../src/session/agent-usage"
import type { SessionMessage } from "../src/session/message"

function assistant(
  id: string,
  tokens: { input: number; output: number; reasoning: number; read: number; write: number },
  usageKnown?: boolean,
  cost?: { value: number; known?: boolean },
) {
  return {
    id,
    type: "assistant",
    content: [{ type: "text", id: `${id}_text`, text: id }],
    tokens: {
      input: tokens.input,
      output: tokens.output,
      reasoning: tokens.reasoning,
      cache: { read: tokens.read, write: tokens.write },
    },
    usageKnown,
    cost: cost?.value,
    costKnown: cost?.known,
  } as unknown as SessionMessage.Assistant
}

test("only a measured zero survives a provider response without positive token counts", () => {
  const zero = { input: 0, output: 0, reasoning: 0, read: 0, write: 0 }
  expect(AgentUsage.isMeasured(assistant("failed", zero))).toBe(false)
  expect(AgentUsage.isMeasured(assistant("unknown", zero, false))).toBe(false)
  expect(AgentUsage.isMeasured(assistant("reported", zero, true))).toBe(true)
  expect(AgentUsage.isMeasured(assistant("legacy", { ...zero, output: 2 }))).toBe(true)
})

test("agent usage follows Claude Code's latest-input and cumulative-output accounting", () => {
  const usage = AgentUsage.summarize([
    assistant("msg_first", { input: 300, output: 80, reasoning: 20, read: 600, write: 100 }, true),
    assistant("msg_second", { input: 400, output: 70, reasoning: 10, read: 900, write: 200 }, true),
    assistant("msg_streaming", { input: 0, output: 0, reasoning: 0, read: 0, write: 0 }, false),
  ])
  expect(usage).toMatchObject({
    inputTokens: 400,
    outputTokens: 150,
    reasoningTokens: 30,
    cacheReadTokens: 900,
    cacheWriteTokens: 200,
  })
  expect(AgentUsage.total(usage)).toBe(1_680)
})

test("agent cost excludes explicitly unknown values and preserves legacy values", () => {
  expect(AgentUsage.cost([
    assistant("msg_known", { input: 0, output: 0, reasoning: 0, read: 0, write: 0 }, true, { value: 2, known: true }),
    assistant("msg_legacy", { input: 0, output: 0, reasoning: 0, read: 0, write: 0 }, true, { value: 3 }),
    assistant("msg_unknown", { input: 0, output: 0, reasoning: 0, read: 0, write: 0 }, false, { value: 999, known: false }),
  ])).toBe(5)
})

test("agent usage accepts a real zero response and legacy nonzero usage", () => {
  expect(
    AgentUsage.total(
      AgentUsage.summarize([
        assistant("msg_legacy", { input: 100, output: 20, reasoning: 0, read: 30, write: 10 }),
        assistant("msg_zero", { input: 0, output: 0, reasoning: 0, read: 0, write: 0 }, true),
      ]),
    ),
  ).toBe(20)
})
