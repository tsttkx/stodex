import { expect, test } from "bun:test"
import { createBodyConverter, createResponseConverter } from "../src/routes/zen/util/provider/provider"
import { anthropicHelper } from "../src/routes/zen/util/provider/anthropic"

const parameters = { type: "object", properties: { query: { type: "string" } }, required: ["query"] }
const chat = {
  model: "fixture",
  messages: [{ role: "user", content: "Hello" }],
  tools: [{ type: "function", function: { name: "lookup", description: "Find a record", parameters } }],
}

const response = {
  id: "fixture",
  object: "chat.completion",
  created: 123,
  model: "fixture",
  choices: [{ index: 0, message: { role: "assistant", content: "Hello" }, finish_reason: "stop" }],
  usage: {
    prompt_tokens: 20,
    completion_tokens: 4,
    total_tokens: 24,
    prompt_tokens_details: { cached_tokens: 7, cache_creation_input_tokens: 3 },
  },
}

for (const from of ["anthropic", "openai", "oa-compat"] as const) {
  for (const to of ["anthropic", "openai", "oa-compat"] as const) {
    if (from === to) continue
    test(`${from} to ${to} preserves an explicit tool prohibition`, () => {
      const input =
        from === "anthropic"
          ? { model: "fixture", messages: [], tool_choice: { type: "none" } }
          : from === "openai"
            ? { model: "fixture", input: "Hello", tool_choice: "none" }
            : { ...chat, tool_choice: "none" }
      expect(createBodyConverter(from, to)(input).tool_choice).toEqual(to === "anthropic" ? { type: "none" } : "none")
    })
  }
}

test("Anthropic prompt totals include cache reads and writes exactly once", () => {
  const result = createResponseConverter(
    "anthropic",
    "oa-compat",
  )({
    id: "fixture",
    type: "message",
    model: "fixture",
    content: [],
    stop_reason: "end_turn",
    usage: { input_tokens: 10, cache_read_input_tokens: 7, cache_creation_input_tokens: 3, output_tokens: 4 },
  })
  expect(result.usage).toEqual(response.usage)
})

test("Chat prompt totals become Anthropic uncached input and cache counters", () => {
  const result = createResponseConverter("oa-compat", "anthropic")(response)
  expect(result.usage).toEqual({
    input_tokens: 10,
    output_tokens: 4,
    cache_read_input_tokens: 7,
    cache_creation_input_tokens: 3,
  })
  expect(result.stop_sequence).toBeNull()
})

test("Responses output includes creation time and successful status", () => {
  expect(createResponseConverter("oa-compat", "openai")(response)).toMatchObject({
    created_at: 123,
    status: "completed",
    error: null,
    incomplete_details: null,
  })
})

test("Responses output represents truncation using incomplete_details", () => {
  const result = createResponseConverter(
    "oa-compat",
    "openai",
  )({ ...response, choices: [{ ...response.choices[0], finish_reason: "length" }] })
  expect(result).toMatchObject({ status: "incomplete", incomplete_details: { reason: "max_output_tokens" } })
  expect(result.output[0].status).toBe("incomplete")
})

test("context-window beta preserves other enabled Anthropic betas without duplicates", () => {
  const headers = new Headers({ "anthropic-beta": "existing-beta,context-1m-2025-08-07" })
  anthropicHelper({ reqModel: "claude-sonnet", providerModel: "claude-sonnet" }).modifyHeaders(headers, "fixture", "")
  expect(headers.get("anthropic-beta")?.split(",")).toEqual(["existing-beta", "context-1m-2025-08-07"])
})

test.each(["anthropic", "oa-compat"] as const)("Responses error body remains an error in %s", (format) => {
  const error = { error: { type: "invalid_request_error", message: "Invalid request", code: "invalid_request" } }
  expect(createResponseConverter("openai", format)(error)).toEqual(error)
})

test("Anthropic string system and conversation messages survive conversion", () => {
  const result = createBodyConverter(
    "anthropic",
    "oa-compat",
  )({
    model: "fixture",
    system: "Be concise",
    messages: [
      { role: "user", content: "Hello" },
      { role: "assistant", content: "Hi" },
    ],
  })
  expect(result.messages).toEqual([
    { role: "system", content: "Be concise" },
    { role: "user", content: "Hello" },
    { role: "assistant", content: "Hi" },
  ])
})
test("Anthropic function definitions keep their name and schema in Chat Completions", () => {
  const result = createBodyConverter(
    "anthropic",
    "oa-compat",
  )({
    model: "fixture",
    messages: [],
    tools: [{ name: "lookup", description: "Find a record", input_schema: parameters }],
  })
  expect(result.tools).toEqual(chat.tools)
})
test("Responses instructions and string input survive conversion", () => {
  const result = createBodyConverter(
    "openai",
    "oa-compat",
  )({ model: "fixture", instructions: "Be concise", input: "Hello" })
  expect(result.messages).toEqual([
    { role: "system", content: "Be concise" },
    { role: "user", content: "Hello" },
  ])
})
test("Responses flat tool definitions reach Anthropic", () => {
  const result = createBodyConverter(
    "openai",
    "anthropic",
  )({
    model: "fixture",
    input: "Hello",
    tools: [{ type: "function", name: "lookup", description: "Find a record", parameters }],
  })
  expect(result.tools[0]).toMatchObject({ name: "lookup", description: "Find a record", input_schema: parameters })
})
test("Responses call IDs stay paired with their tool results", () => {
  const result = createBodyConverter(
    "openai",
    "oa-compat",
  )({
    model: "fixture",
    input: [
      { id: "fc_item", call_id: "call_tool", type: "function_call", name: "lookup", arguments: '{"query":"q"}' },
      { type: "function_call_output", call_id: "call_tool", output: "found" },
    ],
  })
  expect(result.messages[0].tool_calls[0].id).toBe("call_tool")
  expect(result.messages[1].tool_call_id).toBe("call_tool")
})
test("Responses output messages preserve all assistant text blocks", () => {
  const result = createBodyConverter(
    "openai",
    "oa-compat",
  )({
    model: "fixture",
    input: [
      {
        role: "developer",
        content: [
          { type: "input_text", text: "First" },
          { type: "input_text", text: "Second" },
        ],
      },
      {
        role: "assistant",
        content: [
          { type: "output_text", text: "One" },
          { type: "output_text", text: "Two" },
        ],
      },
    ],
  })
  expect(
    result.messages
      .filter((message: { role: string }) => message.role === "system")
      .map((message: { content: string }) => message.content)
      .join("\n"),
  ).toBe("First\nSecond")
  expect(result.messages.at(-1).content).toBe("OneTwo")
})
test("Chat developer messages reach Anthropic system content", () => {
  const result = createBodyConverter(
    "oa-compat",
    "anthropic",
  )({ model: "fixture", messages: [{ role: "developer", content: "Developer instruction" }] })
  expect(result.system[0].text).toBe("Developer instruction")
})
test("Responses input_image URLs use strings", () => {
  const result = createBodyConverter(
    "oa-compat",
    "openai",
  )({
    model: "fixture",
    messages: [
      { role: "user", content: [{ type: "image_url", image_url: { url: "https://example.test/image.png" } }] },
    ],
  })
  expect(result.input[0].content[0]).toEqual({ type: "input_image", image_url: "https://example.test/image.png" })
})
test("Responses images become Chat image_url objects", () => {
  const result = createBodyConverter(
    "openai",
    "oa-compat",
  )({
    model: "fixture",
    input: [{ role: "user", content: [{ type: "input_image", image_url: "https://example.test/image.png" }] }],
  })
  expect(result.messages[0].content[0]).toEqual({
    type: "image_url",
    image_url: { url: "https://example.test/image.png" },
  })
})
test("forced functions use the Responses flat tool_choice schema", () => {
  const result = createBodyConverter(
    "oa-compat",
    "openai",
  )({ ...chat, tool_choice: { type: "function", function: { name: "lookup" } } })
  expect(result.tool_choice).toEqual({ type: "function", name: "lookup" })
})
test("forced Responses functions reach Anthropic tool_choice", () => {
  const result = createBodyConverter(
    "openai",
    "anthropic",
  )({ model: "fixture", input: "Hello", tool_choice: { type: "function", name: "lookup" } })
  expect(result.tool_choice).toEqual({ type: "tool", name: "lookup" })
})
test("Responses completed function calls use call_id and finish as tool calls", () => {
  const result = createResponseConverter(
    "openai",
    "oa-compat",
  )({
    id: "resp_fixture",
    object: "response",
    status: "completed",
    model: "fixture",
    output: [{ type: "function_call", id: "fc_item", call_id: "call_tool", name: "lookup", arguments: "{}" }],
  })
  expect(result.choices[0].message.tool_calls[0].id).toBe("call_tool")
  expect(result.choices[0].finish_reason).toBe("tool_calls")
})
test("Responses token-limit status becomes Anthropic max_tokens", () => {
  const result = createResponseConverter(
    "openai",
    "anthropic",
  )({
    id: "resp_fixture",
    object: "response",
    status: "incomplete",
    incomplete_details: { reason: "max_output_tokens" },
    model: "fixture",
    output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "Partial" }] }],
  })
  expect(result.stop_reason).toBe("max_tokens")
})
