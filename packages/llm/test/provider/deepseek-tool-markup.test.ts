import { expect } from "bun:test"
import { Effect } from "effect"
import { LLM, LLMEvent, ToolDefinition } from "../../src"
import { OpenAIChat } from "../../src/protocols/openai-chat"
import { OpenAIResponses } from "../../src/protocols/openai-responses"
import { Auth, LLMClient } from "../../src/route"
import { it } from "../lib/effect"
import { fixedResponse } from "../lib/http"
import { deltaChunk, toolCallChunk } from "../lib/openai-chunks"
import { sseEvents } from "../lib/sse"

const route = OpenAIChat.route.with({ endpoint: { baseURL: "https://fixture.invalid/v1/" }, auth: Auth.bearer("test") })
const request = LLM.request({
  model: route.model({ id: "deepseek-flash" }), prompt: "Check the report.",
  tools: [ToolDefinition.make({ name: "bash", description: "Shell", inputSchema: { type: "object" } })],
})
const markup = '<｜｜DSML｜｜ calls>\n<｜｜DSML｜｜ invoke name="bash"><｜｜DSML｜｜ parameter name="command" string="true">Get-Content "C:\\reports\\review.md" | Select-Object -First 1</｜｜DSML｜｜ parameter><｜｜DSML｜｜ parameter name="timeout" string="false">1000</｜｜DSML｜｜ parameter></｜｜DSML｜｜ invoke>\n</｜｜DSML｜｜ calls>'
const body = (text: string, split = false) => sseEvents(
  ...(split ? Array.from(text).map(content => deltaChunk({ content })) : [deltaChunk({ content: text })]),
  deltaChunk({}, "stop"),
)

it.effect("accepts attribute order and whitespace without changing parameter bytes", () => Effect.gen(function* () {
  const text = markup
    .replace('invoke name="bash"', 'invoke\n name = "bash" ')
    .replace('parameter name="command" string="true"', 'parameter string = "true"\n name = "command" ')
    .replace('parameter name="timeout" string="false"', 'parameter string="false" name="timeout"')
  const response = yield* LLMClient.generate(request).pipe(Effect.provide(fixedResponse(body(text, true))))
  expect(response.events.filter(LLMEvent.is.toolCall)).toMatchObject([{
    name: "bash", input: { command: 'Get-Content "C:\\reports\\review.md" | Select-Object -First 1', timeout: 1000 },
  }])
}))

for (const split of [false, true]) {
  it.effect(`recovers DeepSeek calls through canonical dispatch events, split=${split}`, () => Effect.gen(function* () {
    const response = yield* LLMClient.generate(request).pipe(Effect.provide(fixedResponse(body(markup, split))))
    expect(response.text).toBe("")
    const calls = response.events.filter(LLMEvent.is.toolCall)
    expect(calls).toHaveLength(1)
    expect(calls[0]).toMatchObject({
      name: "bash", input: { command: 'Get-Content "C:\\reports\\review.md" | Select-Object -First 1', timeout: 1000 },
    })
    expect(calls[0]?.providerExecuted).not.toBe(true)
    expect(response.events.filter(LLMEvent.is.toolInputStart)).toHaveLength(1)
    expect(response.events.filter(LLMEvent.is.finish)).toMatchObject([{ reason: "tool-calls" }])
  }))
}

for (const [name, text] of [
  ["unknown-tool", markup.replace('name="bash"', 'name="unavailable"')],
  ["malformed-json", markup.replace(">1000<", ">undefined<")],
  ["incomplete", markup.replace("</｜｜DSML｜｜ calls>", "")],
  ["trailing-prose", `${markup}\nAll done.`],
  ["duplicate-parameter", markup.replace('name="timeout"', 'name="command"')],
  ["duplicate-attribute", markup.replace('name="bash"', 'name="bash" name="bash"')],
  ["unknown-attribute", markup.replace('name="bash"', 'name="bash" execute="true"')],
  ["missing-attribute", markup.replace(' string="false"', '')],
  ["prototype-parameter", markup.replace('name="timeout"', 'name="__proto__"')],
  ["invalid-second-call", markup.replace("</｜｜DSML｜｜ calls>",
    markup.slice(markup.indexOf("<｜｜DSML｜｜ invoke")).replace('name="bash"', 'name="unavailable"'))],
  ["unsupported-envelope", "<｜DSML｜unknown>not a valid tool call</｜DSML｜unknown>"],
] as const) {
  it.effect(`rejects ${name} without inventing a successful stop`, () => Effect.gen(function* () {
    const error = yield* LLMClient.generate(request).pipe(Effect.provide(fixedResponse(body(text))), Effect.flip)
    expect(error.reason._tag).toBe("InvalidProviderOutput")
    expect(error.message).toContain("DeepSeek tool markup")
  }))
}

it.effect("tool-free recap cannot execute leaked markup", () => Effect.gen(function* () {
  const error = yield* LLMClient.generate(LLM.updateRequest(request, { tools: [], toolChoice: "none" }))
    .pipe(Effect.provide(fixedResponse(body(markup))), Effect.flip)
  expect(error.reason._tag).toBe("InvalidProviderOutput")
}))

it.effect("preserves quoted markup and ordinary streaming text", () => Effect.gen(function* () {
  for (const text of ["Hello!", `Example:\n\`\`\`\n${markup}\n\`\`\``, "a < b", "  hello", "<", " ", "<|"]) {
    const response = yield* LLMClient.generate(request).pipe(Effect.provide(fixedResponse(body(text, true))))
    expect(response.text).toBe(text)
    expect(response.events.filter(LLMEvent.is.toolCall)).toHaveLength(0)
  }
}))

it.effect("Responses recovers multiple DSML calls with distinct dispatch identities", () => Effect.gen(function* () {
  const selected = OpenAIResponses.route.with({ endpoint: { baseURL: "https://fixture.invalid/v1/" }, auth: Auth.bearer("test") })
  const next = LLM.updateRequest(request, { model: selected.model({ id: "deepseek-flash" }) })
  const two = markup.replace("</｜｜DSML｜｜ calls>", markup.slice(markup.indexOf("<｜｜DSML｜｜ invoke")))
  const response = yield* LLMClient.generate(next).pipe(Effect.provide(fixedResponse(sseEvents(
    ...Array.from(two).map(delta => ({ type: "response.output_text.delta", item_id: "msg_1", delta })),
    { type: "response.completed", response: { id: "resp_dsml" } },
  ))))
  expect(response.text).toBe("")
  const calls = response.events.filter(LLMEvent.is.toolCall)
  expect(calls).toHaveLength(2)
  expect(calls[0]!.id).not.toBe(calls[1]!.id)
  expect(response.events.filter(LLMEvent.is.finish)).toMatchObject([{ reason: "tool-calls" }])
}))

it.effect("native calls remain unchanged and mixed native/text calls are rejected", () => Effect.gen(function* () {
  const native = toolCallChunk("native-id", "bash", '{"command":"Get-Date"}')
  const response = yield* LLMClient.generate(request).pipe(
    Effect.provide(fixedResponse(sseEvents(native, deltaChunk({}, "tool_calls")))),
  )
  expect(response.events.filter(LLMEvent.is.toolCall)).toMatchObject([{ id: "native-id", name: "bash" }])
  const error = yield* LLMClient.generate(request).pipe(
    Effect.provide(fixedResponse(sseEvents(deltaChunk({ content: markup }), native, deltaChunk({}, "stop")))),
    Effect.flip,
  )
  expect(error.reason._tag).toBe("InvalidProviderOutput")
}))

it.effect("does not reinterpret other providers' text", () => Effect.gen(function* () {
  const response = yield* LLMClient.generate(LLM.updateRequest(request, { model: route.model({ id: "other-model" }) }))
    .pipe(Effect.provide(fixedResponse(body(markup))))
  expect(response.text).toBe(markup)
  expect(response.events.filter(LLMEvent.is.toolCall)).toHaveLength(0)
}))
