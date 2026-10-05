import { expect, test } from "bun:test"
import { Effect, Stream } from "effect"
import { LLMAISDK } from "@/session/llm/ai-sdk"

type AdapterEvent = Parameters<typeof LLMAISDK.toLLMEvents>[1]

for (const id of ["__proto__", "constructor", "toString", "call-normal"]) {
  test(`AI SDK tool events preserve the literal call ID ${id}`, async () => {
    const state = LLMAISDK.adapterState()
    const input: AdapterEvent[] = [
      { type: "tool-input-start", id, toolName: "lookup" },
      { type: "tool-input-delta", id, delta: "{}" },
      { type: "tool-input-end", id },
      { type: "tool-call", toolCallId: id, toolName: "lookup", input: {} },
      { type: "tool-result", toolCallId: id, toolName: "lookup", input: {}, output: "done" },
      { type: "tool-input-start", id, toolName: "second" },
      { type: "tool-error", toolCallId: id, toolName: "second", input: {}, error: new Error("failed") },
    ]
    const result = await Effect.runPromise(
      Stream.fromIterable(input).pipe(
        Stream.mapEffect((event) => LLMAISDK.toLLMEvents(state, event)),
        Stream.runCollect,
      ),
    )
    expect(result.flat()).toMatchObject([
      { type: "tool-input-start", id, name: "lookup" },
      { type: "tool-input-delta", id, name: "lookup", text: "{}" },
      { type: "tool-input-end", id, name: "lookup" },
      { type: "tool-call", id, name: "lookup", input: {} },
      { type: "tool-result", id, name: "lookup", result: { type: "json", value: "done" } },
      { type: "tool-input-start", id, name: "second" },
      { type: "tool-error", id, name: "second", message: "failed" },
    ])
  })
}

for (const id of ["__proto__", "constructor", "toString"]) {
  test(`AI SDK missing tool names use the unknown fallback for ${id}`, async () => {
    const state = LLMAISDK.adapterState()
    const input: AdapterEvent[] = [
      { type: "tool-input-delta", id, delta: "{}" },
      { type: "tool-input-end", id },
      { type: "tool-result", toolCallId: id, toolName: "provided", input: {}, output: "done" },
      { type: "tool-error", toolCallId: id, toolName: "provided", input: {}, error: new Error("failed") },
    ]
    const result = await Effect.runPromise(
      Stream.fromIterable(input).pipe(
        Stream.mapEffect((event) => LLMAISDK.toLLMEvents(state, event)),
        Stream.runCollect,
      ),
    )
    expect(result.flat()).toMatchObject([
      { type: "tool-input-delta", id, name: "unknown" },
      { type: "tool-input-end", id, name: "unknown" },
      { type: "tool-result", id, name: "unknown" },
      { type: "tool-error", id, name: "provided" },
    ])
  })
}
