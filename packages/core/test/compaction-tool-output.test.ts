import { expect, test } from "bun:test"
import { Effect, Layer } from "effect"
import { Message, ToolCallPart, ToolResultPart } from "@stodex-ai/llm"
import { AppNodeBuilder } from "../src/effect/app-node-builder"
import { LayerNode } from "../src/effect/layer-node"
import { FSUtil } from "../src/fs-util"
import { Global } from "../src/global"
import { Config } from "../src/config"
import { SessionSchema } from "../src/session/schema"
import { ToolOutputStore } from "../src/tool-output-store"
import { ToolResultBudget } from "../src/session/runner/tool-result-budget"
import { SessionMemoryCompaction } from "../src/session/runner/session-memory-compaction"
import { CompactionToolOutput } from "../src/session/compaction-tool-output"
import { CompactionRecent } from "../src/session/compaction-recent"
import { tmpdir } from "./fixture/tmpdir"

test("budgeted extraction cannot certify unseen tails in live, inherited or replayed history", async () => {
  await using tmp = await tmpdir()
  const messages = [
    Message.make({ id: "user", role: "user", content: "Compare all six sources; retain their final findings." }),
    Message.make({ id: "tools", role: "assistant", content: Array.from({ length: 6 }, (_, index) =>
      ToolCallPart.make({ id: `fetch-${index}`, name: "webfetch", input: { url: `https://example.com/${index}` } })),
    }),
    ...Array.from({ length: 6 }, (_, index) => Message.make({ id: "tools", role: "tool", content:
      ToolResultPart.make({ id: `fetch-${index}`, name: "webfetch", result: { type: "text",
        value: "navigation ".repeat(4_000) + `FINAL_FINDING_${index}=unique-tail-fact`,
      } }),
    })),
    Message.make({ id: "covered", role: "assistant", content: "Continue comparing the six results." }),
  ]
  const layer = AppNodeBuilder.build(LayerNode.group([ToolOutputStore.node, FSUtil.node]), [
    [Global.node, Global.layerWith({ data: tmp.path })], [Config.node, Layer.empty],
  ])
  await Effect.runPromise(Effect.gen(function* () {
    const store = yield* ToolOutputStore.Service
    const state = ToolResultBudget.create()
    const main = yield* ToolResultBudget.apply({ sessionID: SessionSchema.ID.make("ses_compact_review"), messages, state, store })
    expect(main.newlyReplaced).toHaveLength(2)
    for (const replacementState of [state, ToolResultBudget.clone(state), ToolResultBudget.reconstruct(messages, main.newlyReplaced)]) {
      const extraction = yield* ToolResultBudget.apply({
        sessionID: SessionSchema.ID.make("ses_compact_review_memory"), messages, state: replacementState, store,
      })
      expect(JSON.stringify(extraction.messages)).not.toContain("FINAL_FINDING_0")
      expect(JSON.stringify(extraction.messages)).toContain("<persisted-output>")
      expect(SessionMemoryCompaction.prepare({ messages: extraction.messages, lastSummarizedMessageID: "covered" })).toBeUndefined()
    }
    const saved = CompactionToolOutput.references(main.messages)
    expect(saved).toHaveLength(2)
    expect(CompactionToolOutput.references([...saved, ...main.messages])).toEqual(saved)
    const restored = CompactionRecent.parse(JSON.stringify({ type: "session-memory-recent-v1", messages: saved }))!
    expect(CompactionToolOutput.references(restored)).toEqual(saved)
    expect(CompactionRecent.hasConversationMessages(restored)).toBe(false)
    expect(JSON.stringify(messages)).toContain("FINAL_FINDING_0")
  }).pipe(Effect.provide(layer)))
})

test.each(["text", "content", "error"] as const)("an old %s preview cannot disappear outside the recent-message window", (type) => {
  const preview = ToolOutputStore.buildPersistedOutput({ filepath: "/managed/tool_full.txt", originalSize: 50_000, preview: "head", hasMore: true })
  const part = ToolResultPart.make({ id: "fetch", name: "webfetch", result: type === "content"
    ? { type, value: [{ type: "text", text: preview }, { type: "file", mime: "image/png", uri: "data:image/png;base64,eA==" }] }
    : { type, value: preview } })
  const messages = [Message.tool(part), ...Array.from({ length: 6 }, (_, index) =>
    Message.make({ id: `recent-${index}`, role: index % 2 ? "assistant" : "user", content: "detail ".repeat(2_000) }))]
  expect(SessionMemoryCompaction.calculateMessagesToKeepIndex(messages, messages.length - 1)).toBeGreaterThan(0)
  expect(SessionMemoryCompaction.prepare({ messages, lastSummarizedMessageID: "recent-5" })).toBeUndefined()
  const references = CompactionToolOutput.references(messages)
  expect(references).toHaveLength(1)
  expect(JSON.stringify(references)).toContain("/managed/tool_full.txt")
  expect(JSON.stringify(references)).not.toContain("base64")
})
