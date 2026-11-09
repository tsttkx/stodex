import { expect, test } from "bun:test"
import { LLM, Message } from "@stodex-ai/llm"
import { route } from "@stodex-ai/llm/protocols/openai-responses"
import { Schema } from "effect"
import { measureCompactionInput } from "../src/session/compaction-usage"
import { SessionMessage } from "../src/session/message"

const model = route.with({ provider: "fixture" }).model({ id: "astra" })
const original = Message.make({ id: "msg_user", role: "user", content: "Original task" })
const reply = Message.make({
  id: "msg_reply",
  role: "assistant",
  content: [
    { type: "reasoning", text: "", providerMetadata: { openai: { reasoningEncryptedContent: "x".repeat(303308) } } },
    { type: "text", text: "Done" },
  ],
})
const previous = LLM.request({ model, messages: [original, Message.user("temporary guidance ".repeat(25))] })
const basis = measureCompactionInput(previous, []).basis
const saved = {
  type: "assistant",
  id: reply.id,
  time: { created: 1, completed: 2 },
  agent: "general",
  model: { id: model.id, providerID: model.provider },
  content: [],
  tokens: { input: 297, output: 90, reasoning: 25, cache: { read: 175488, write: 0 } },
  usageKnown: true,
  inputBasis: basis,
}
const decoded = (data: unknown) => [
  { message: Schema.decodeUnknownSync(SessionMessage.Message)(JSON.parse(JSON.stringify(data))) },
]

test("a resumed request subtracts replaced reminders and accounts for retained reasoning and cache exactly once", () => {
  const request = LLM.request({
    model,
    messages: [original, reply, Message.tool({ id: "c", name: "echo", result: "ok" })],
  })
  const restored = decoded(saved)
  const estimate = measureCompactionInput(request, restored).estimate
  expect(estimate.source).toBe("usage-delta")
  expect(estimate.previousInput).toBe(175785)
  expect(estimate.projectedInput).toBeGreaterThan(175700)
  expect(estimate.projectedInput).toBeLessThan(175900)
  const retained = LLM.updateRequest(request, { messages: [...request.messages, previous.messages[1]!] })
  expect(measureCompactionInput(retained, restored).estimate.projectedInput).toBeGreaterThan(
    estimate.projectedInput + 100,
  )
  expect(JSON.stringify(basis).length).toBeLessThan(150)
})

test("new tool output, instructions, available tools and structured output each add to the next request", () => {
  const base = LLM.request({ model, messages: [original, reply] })
  const large = "real data ".repeat(30000)
  for (const request of [
    LLM.updateRequest(base, { messages: [...base.messages, Message.tool({ id: "c", name: "read", result: large })] }),
    LLM.updateRequest(base, { system: large }),
    LLM.updateRequest(base, { tools: [{ name: "search", description: large, inputSchema: { type: "object" } }] }),
    LLM.updateRequest(base, { responseFormat: { type: "json", schema: { type: "string", description: large } } }),
  ]) {
    const estimate = measureCompactionInput(request, decoded(saved)).estimate
    expect(estimate.source).toBe("usage-delta")
    expect(estimate.projectedInput).toBeGreaterThan(231200)
  }
})

test("a provider-reported zero can anchor the next input while a legacy zero placeholder cannot", () => {
  const small = LLM.request({ model, messages: [original] })
  const next = LLM.updateRequest(small, { messages: [original, reply] })
  const zero = {
    ...saved,
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    inputBasis: measureCompactionInput(small, []).basis,
  }
  expect(measureCompactionInput(next, decoded(zero)).estimate).toMatchObject({
    source: "usage-delta",
    previousInput: 0,
  })
  expect(
    measureCompactionInput(next, decoded({ ...zero, usageKnown: undefined })).estimate.previousInput,
  ).toBeUndefined()
})

test("decreasing a task budget and rotating a prompt cache key keep the provider usage baseline", () => {
  const options = (remaining: number) => ({
    anthropic: { taskBudget: { total: 10000, remaining } },
    openai: { promptCacheKey: `turn-${remaining}` },
  })
  const earlier = LLM.updateRequest(previous, { providerOptions: options(9500) })
  const request = LLM.request({ model, messages: [original, reply], providerOptions: options(8000) })
  const measured = decoded({ ...saved, inputBasis: measureCompactionInput(earlier, []).basis })
  expect(measureCompactionInput(request, measured).estimate.source).toBe("usage-delta")
})

test("an unmetered intervening turn is included in the delta without crossing model or epoch boundaries", () => {
  const unknown = decoded({ ...saved, id: "msg_unmetered", usageKnown: false })
  const request = LLM.request({
    model,
    messages: [
      original,
      reply,
      Message.make({ id: "msg_unmetered", role: "assistant", content: "some more work ".repeat(600) }),
    ],
  })
  const estimate = measureCompactionInput(request, [...decoded(saved), ...unknown]).estimate
  expect(estimate).toMatchObject({ source: "usage-delta", previousInput: 175785 })
  expect(estimate.projectedInput).toBeGreaterThan(177000)
  const switched = decoded({
    type: "model-switched",
    id: "msg_changed",
    model: { providerID: "fixture", id: "other" },
    time: { created: 3 },
  })
  expect(
    measureCompactionInput(request, [...decoded(saved), ...switched, ...unknown]).estimate.previousInput,
  ).toBeUndefined()
})

test("reverted content, route or model changes, missing usage and compaction boundaries discard the old baseline", () => {
  const next = LLM.request({ model, messages: [original, reply] })
  for (const request of [
    LLM.updateRequest(next, {
      messages: [Message.make({ id: original.id, role: "user", content: "edited task" }), reply],
    }),
    LLM.updateRequest(next, {
      model: route.with({ provider: "fixture", endpoint: { baseURL: "https://other.invalid" } }).model({ id: "astra" }),
    }),
    LLM.updateRequest(next, { model: route.with({ provider: "fixture" }).model({ id: "new-model" }) }),
  ]) {
    expect(measureCompactionInput(request, decoded(saved)).estimate).toMatchObject({
      source: "estimated",
      previousInput: undefined,
    })
  }
  const boundary = decoded({
    type: "compaction",
    id: "msg_boundary",
    time: { created: 3 },
    summary: "Short summary",
    recent: "",
    reason: "auto",
  })
  for (const entries of [[...decoded(saved), ...boundary], decoded({ ...saved, usageKnown: false })]) {
    const estimate = measureCompactionInput(next, entries).estimate
    expect(estimate.previousInput).toBeUndefined()
    expect(estimate.projectedInput).toBeLessThan(150)
  }
  const legacy = measureCompactionInput(next, decoded({ ...saved, inputBasis: undefined })).estimate
  expect(legacy.source).toBe("estimated")
  expect(legacy.projectedInput).toBeGreaterThanOrEqual(175785)
  expect(legacy.projectedInput).toBeLessThan(176000)
})
