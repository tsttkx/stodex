import { expect, test } from "bun:test"
import { OpenAICompatibleChatLanguageModel } from "@opencode-ai/core/github-copilot/chat/openai-compatible-chat-language-model"
import { OpenAIResponsesLanguageModel } from "@opencode-ai/core/github-copilot/responses/openai-responses-language-model"
import { prepareResponsesTools } from "@opencode-ai/core/github-copilot/responses/openai-responses-prepare-tools"
import type { LanguageModelV3StreamPart } from "@ai-sdk/provider"

const prompt = [{ role: "user" as const, content: [{ type: "text" as const, text: "Hello" }] }]
const completed = { type: "response.completed", response: { usage: { input_tokens: 1, output_tokens: 2 } } }

function config(events: unknown[]) {
  return {
    provider: "copilot",
    url: () => "https://copilot.invalid/responses",
    headers: () => ({}),
    fetch: Object.assign(
      async () =>
        new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""), {
          headers: { "content-type": "text/event-stream" },
        }),
      { preconnect() {} },
    ),
  }
}

async function collect(stream: ReadableStream<LanguageModelV3StreamPart>) {
  const parts: LanguageModelV3StreamPart[] = []
  for await (const part of stream) parts.push(part)
  return parts
}

test.each([
  { type: "response.failed", response: { error: { code: "server_error", message: "upstream failed" } } },
  { type: "error", code: "server_error", message: "upstream failed", param: null, sequence_number: 1 },
  { type: "response.created" },
])("keeps a Responses failure visible after later completion: %j", async (event) => {
  const model = new OpenAIResponsesLanguageModel("test", config([event, completed]))
  const result = await collect((await model.doStream({ prompt })).stream)
  expect(result.some((part) => part.type === "error")).toBe(true)
  expect(result.at(-1)).toMatchObject({ type: "finish", finishReason: { unified: "error" } })
})

test("continues through unknown Responses control events", async () => {
  const model = new OpenAIResponsesLanguageModel("test", config([{ type: "response.future_control" }, completed]))
  const result = await collect((await model.doStream({ prompt })).stream)
  expect(result.some((part) => part.type === "error")).toBe(false)
  expect(result.at(-1)).toMatchObject({ type: "finish", finishReason: { unified: "stop" } })
})

test("keeps a Chat stream failure visible after a later stop chunk", async () => {
  const model = new OpenAICompatibleChatLanguageModel(
    "test",
    config([{ error: { message: "upstream failed" } }, { choices: [{ delta: {}, finish_reason: "stop" }] }]),
  )
  const result = await collect((await model.doStream({ prompt })).stream)
  expect(result.at(-1)).toMatchObject({ type: "finish", finishReason: { unified: "error" } })
})

test("preserves a late Chat reasoning signature on the completed text part", async () => {
  const model = new OpenAICompatibleChatLanguageModel(
    "test",
    config([
      { choices: [{ delta: { reasoning_text: "thinking" } }] },
      { choices: [{ delta: { content: "answer" } }] },
      { choices: [{ delta: { reasoning_opaque: "late-signature" }, finish_reason: "stop" }] },
    ]),
  )
  const result = await collect((await model.doStream({ prompt })).stream)
  expect(result.find((part) => part.type === "text-end")).toMatchObject({
    providerMetadata: { copilot: { reasoningOpaque: "late-signature" } },
  })
})

test("keeps a custom function named web_search a function", () => {
  expect(
    prepareResponsesTools({
      tools: [{ type: "function", name: "web_search", inputSchema: { type: "object" } }],
      toolChoice: { type: "tool", toolName: "web_search" },
      strictJsonSchema: false,
    }).toolChoice,
  ).toEqual({ type: "function", name: "web_search" })
})

test("resolves a named provider tool choice through its registered ID", () => {
  expect(
    prepareResponsesTools({
      tools: [{ type: "provider", id: "openai.web_search", name: "search_docs", args: {} }],
      toolChoice: { type: "tool", toolName: "search_docs" },
      strictJsonSchema: false,
    }).toolChoice,
  ).toEqual({ type: "web_search" })
})

test("keeps the configured web search name throughout streaming", async () => {
  const item = {
    type: "web_search_call",
    id: "search_1",
    status: "completed",
    action: { type: "search", query: "docs" },
  }
  const model = new OpenAIResponsesLanguageModel(
    "test",
    config([
      { type: "response.output_item.added", output_index: 0, item },
      { type: "response.output_item.done", output_index: 0, item },
      completed,
    ]),
  )
  const result = await collect(
    (
      await model.doStream({
        prompt,
        tools: [{ type: "provider", id: "openai.web_search", name: "search_docs", args: {} }],
      })
    ).stream,
  )
  expect(result.filter((part) => "toolName" in part).map((part) => part.toolName)).toEqual([
    "search_docs",
    "search_docs",
    "search_docs",
  ])
})

test("keeps local shell arguments and tool finish reason in nonstreaming generation", async () => {
  const model = new OpenAIResponsesLanguageModel("test", {
    ...config([]),
    fetch: Object.assign(
      async () =>
        Response.json({
          id: "response_1",
          created_at: 1,
          model: "test",
          usage: { input_tokens: 1, output_tokens: 1 },
          output: [
            {
              type: "local_shell_call",
              id: "shell_item",
              call_id: "shell_1",
              action: {
                type: "exec",
                command: ["echo", "hello"],
                timeout_ms: 100,
                working_directory: "/project",
                env: { FOO: "bar" },
              },
            },
          ],
        }),
      { preconnect() {} },
    ),
  })
  const result = await model.doGenerate({ prompt })
  const call = result.content.find((part) => part.type === "tool-call")
  expect(call?.type === "tool-call" && JSON.parse(call.input)).toEqual({
    action: {
      type: "exec",
      command: ["echo", "hello"],
      timeoutMs: 100,
      workingDirectory: "/project",
      env: { FOO: "bar" },
    },
  })
  expect(result.finishReason.unified).toBe("tool-calls")
})
