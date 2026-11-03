import { describe, expect } from "bun:test"
import { Effect, Layer } from "effect"
import { Message, ToolResultPart } from "@stodex-ai/llm"
import { SessionV2 } from "@stodex-ai/core/session"
import { ToolOutputStore } from "@stodex-ai/core/tool-output-store"
import { ToolResultBudget } from "@stodex-ai/core/session/runner/tool-result-budget"
import { testEffect } from "./lib/effect"

const sessionID = SessionV2.ID.make("ses_budget_test")
const persisted = new Map<string, ToolOutputStore.PersistInput>()
const store = Layer.succeed(
  ToolOutputStore.Service,
  ToolOutputStore.Service.of({
    limits: () => Effect.succeed({ maxLines: 2_000, maxBytes: 50_000 }),
    persist: (input) =>
      Effect.sync(() => {
        persisted.set(input.toolCallID, input)
        return {
          filepath: `/managed/${input.toolCallID}.txt`,
          originalSize: input.content.length,
          preview: input.content.slice(0, 2_000),
          hasMore: true,
        }
      }),
    bound: () => Effect.die("unused"),
    cleanup: () => Effect.void,
  }),
)
const it = testEffect(store)

function messages(first: string, second: string) {
  return [
    Message.assistant([
      { type: "tool-call", id: "call-1", name: "echo", input: { text: "one" } },
      { type: "tool-call", id: "call-2", name: "echo", input: { text: "two" } },
    ]),
    Message.tool(ToolResultPart.make({ id: "call-1", name: "echo", result: { type: "text", value: first } })),
    Message.tool(ToolResultPart.make({ id: "call-2", name: "echo", result: { type: "text", value: second } })),
  ]
}

describe("ToolResultBudget", () => {
  it.effect("does not resurrect cleared results from live, replayed or inherited replacement state", () =>
    Effect.gen(function* () {
      persisted.clear()
      const state = ToolResultBudget.create()
      const outputStore = yield* ToolOutputStore.Service
      const first = yield* ToolResultBudget.apply({
        sessionID,
        messages: messages("redundant navigation ".repeat(10_000), "keep recent result"),
        state,
        store: outputStore,
        limit: 100_000,
      })
      expect(first.newlyReplaced).toHaveLength(1)
      const compacted = messages(ToolOutputStore.TOOL_RESULT_CLEARED_MESSAGE, "keep recent result")
      for (const restored of [
        state,
        ToolResultBudget.reconstruct(compacted, first.newlyReplaced, state.replacements),
      ]) {
        const next = yield* ToolResultBudget.apply({
          sessionID,
          messages: compacted,
          state: restored,
          store: outputStore,
        })
        expect(next.messages).toEqual(compacted)
        expect(next.newlyReplaced).toEqual([])
      }
      expect(persisted.size).toBe(1)
    }),
  )

  it.effect("freezes largest fresh result decisions and reapplies exact replacements", () =>
    Effect.gen(function* () {
      persisted.clear()
      const state = ToolResultBudget.create()
      const first = yield* ToolResultBudget.apply({
        sessionID,
        messages: messages("a".repeat(150_000), "b".repeat(100_000)),
        state,
        store: yield* ToolOutputStore.Service,
        limit: 200_000,
      })
      expect(first.newlyReplaced).toHaveLength(1)
      expect(first.newlyReplaced[0]?.toolUseId).toBe("call-1")
      const replacement = first.newlyReplaced[0]!.replacement
      const second = yield* ToolResultBudget.apply({
        sessionID,
        messages: messages("a".repeat(150_000), "b".repeat(100_000)),
        state,
        store: yield* ToolOutputStore.Service,
        limit: 200_000,
      })
      expect(second.newlyReplaced).toEqual([])
      expect(second.messages[1]?.content[0]).toMatchObject({ result: { value: replacement } })
      expect(persisted.size).toBe(1)
    }),
  )

  it.effect("clones state without sharing future replacement decisions", () =>
    Effect.gen(function* () {
      const source = ToolResultBudget.create()
      source.seenIds.add("call-source")
      source.replacements.set("call-source", "replacement")
      const clone = ToolResultBudget.clone(source)
      clone.seenIds.add("call-clone")
      clone.replacements.set("call-clone", "replacement")
      expect(source.seenIds.has("call-clone")).toBe(false)
      expect(source.replacements.has("call-clone")).toBe(false)
    }),
  )
})
