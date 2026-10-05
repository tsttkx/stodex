import { expect, test } from "bun:test"
import { Anthropic } from "../../../workflow-engine/node_modules/@anthropic-ai/sdk/index.js"
import { OpenAI } from "../../function/node_modules/openai/index.js"
import { createStreamPartConverter } from "../src/routes/zen/util/provider/provider"

type Format = "anthropic" | "openai" | "oa-compat"
const formats: Format[] = ["anthropic", "openai", "oa-compat"]
const frame = (value: Record<string, unknown>) =>
  `${typeof value.type === "string" ? `event:${value.type}\r\n` : ""}data:${JSON.stringify(value)}`
const tools = [
  { id: "call_a", name: "lookup", arguments: '{"query":"first"}' },
  { id: "call_b", name: "lookup", arguments: '{"query":"second"}' },
]

function source(format: Format) {
  if (format === "oa-compat") {
    const base = { id: "fixture_id", model: "fixture_model", object: "chat.completion.chunk", created: 123 }
    return [
      frame({ ...base, choices: [{ index: 0, delta: { role: "assistant", content: "Hello " }, finish_reason: null }] }),
      frame({
        ...base,
        choices: [
          {
            index: 0,
            delta: {
              content: "world",
              tool_calls: tools.map((tool, index) => ({
                index,
                id: tool.id,
                type: "function",
                function: { name: tool.name, arguments: tool.arguments.slice(0, 10) },
              })),
            },
            finish_reason: null,
          },
        ],
      }),
      frame({
        ...base,
        choices: [
          {
            index: 0,
            delta: {
              tool_calls: tools.map((tool, index) => ({ index, function: { arguments: tool.arguments.slice(10) } })),
            },
            finish_reason: null,
          },
        ],
      }),
      frame({ ...base, choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] }),
      frame({
        ...base,
        choices: [],
        usage: {
          prompt_tokens: 17,
          completion_tokens: 9,
          total_tokens: 26,
          prompt_tokens_details: { cached_tokens: 5 },
        },
      }),
      "data: [DONE]",
    ]
  }
  if (format === "anthropic")
    return [
      frame({
        type: "message_start",
        message: {
          id: "fixture_id",
          model: "fixture_model",
          type: "message",
          role: "assistant",
          content: [],
          stop_reason: null,
          stop_sequence: null,
          usage: { input_tokens: 12, cache_read_input_tokens: 5, output_tokens: 1 },
        },
      }),
      frame({ type: "content_block_start", index: 0, content_block: { type: "text", text: "Hello " } }),
      frame({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "world" } }),
      frame({ type: "content_block_stop", index: 0 }),
      ...tools.flatMap((tool, index) => [
        frame({
          type: "content_block_start",
          index: index + 1,
          content_block: { type: "tool_use", id: tool.id, name: tool.name, input: {} },
        }),
        frame({
          type: "content_block_delta",
          index: index + 1,
          delta: { type: "input_json_delta", partial_json: tool.arguments.slice(0, 10) },
        }),
        frame({
          type: "content_block_delta",
          index: index + 1,
          delta: { type: "input_json_delta", partial_json: tool.arguments.slice(10) },
        }),
        frame({ type: "content_block_stop", index: index + 1 }),
      ]),
      frame({
        type: "message_delta",
        delta: { stop_reason: "tool_use", stop_sequence: null },
        usage: { output_tokens: 9 },
      }),
      frame({ type: "message_stop" }),
    ]
  return [
    frame({
      type: "response.created",
      response: {
        id: "fixture_id",
        model: "fixture_model",
        object: "response",
        created_at: 123,
        status: "in_progress",
        output: [],
      },
    }),
    frame({
      type: "response.output_item.added",
      output_index: 0,
      item: { type: "message", id: "msg_text", role: "assistant", content: [] },
    }),
    frame({
      type: "response.content_part.added",
      output_index: 0,
      content_index: 0,
      item_id: "msg_text",
      part: { type: "output_text", text: "", annotations: [] },
    }),
    frame({ type: "response.output_text.delta", output_index: 0, content_index: 0, delta: "Hello " }),
    frame({ type: "response.output_text.delta", output_index: 0, content_index: 0, delta: "world" }),
    ...tools.flatMap((tool, index) => [
      frame({
        type: "response.output_item.added",
        output_index: index + 1,
        item: { id: `fc_${index}`, type: "function_call", call_id: tool.id, name: tool.name, arguments: "" },
      }),
      frame({ type: "response.function_call_arguments.delta", output_index: index + 1, delta: tool.arguments }),
      frame({ type: "response.function_call_arguments.done", output_index: index + 1, arguments: tool.arguments }),
    ]),
    frame({
      type: "response.completed",
      response: {
        id: "fixture_id",
        model: "fixture_model",
        status: "completed",
        output: [
          { type: "message" },
          ...tools.map((tool) => ({
            type: "function_call",
            call_id: tool.id,
            name: tool.name,
            arguments: tool.arguments,
          })),
        ],
        usage: { input_tokens: 17, output_tokens: 9, total_tokens: 26, input_tokens_details: { cached_tokens: 5 } },
      },
    }),
  ]
}

function convert(from: Format, to: Format, input = source(from)) {
  const converter = createStreamPartConverter(from, to)
  return (
    input
      .map((part) => converter(part))
      .filter(Boolean)
      .join("\n\n") + "\n\n"
  )
}

async function consume(format: Format, text: string) {
  // Exercise the installed SDK parsers with a local byte stream, without a model request.
  const fetch = async () => new Response(text, { headers: { "content-type": "text/event-stream" } })
  if (format === "anthropic") {
    const client = new Anthropic({ apiKey: "fixture", fetch })
    const result = await client.messages.stream({ model: "fixture", messages: [], max_tokens: 100 }).finalMessage()
    return {
      id: result.id,
      model: result.model,
      text: result.content
        .filter((part) => part.type === "text")
        .map((part) => part.text)
        .join(""),
      tools: result.content
        .filter((part) => part.type === "tool_use")
        .map((part) => ({ id: part.id, name: part.name, arguments: JSON.stringify(part.input) })),
      input: result.usage.input_tokens + (result.usage.cache_read_input_tokens ?? 0),
      output: result.usage.output_tokens,
    }
  }
  const client = new OpenAI({ apiKey: "fixture", fetch })
  if (format === "openai") {
    const result = await client.responses.stream({ model: "fixture", input: "Hello" }).finalResponse()
    return {
      id: result.id,
      model: result.model,
      text: result.output
        .filter((part) => part.type === "message")
        .flatMap((part) => part.content)
        .filter((part) => part.type === "output_text")
        .map((part) => part.text)
        .join(""),
      tools: result.output
        .filter((part) => part.type === "function_call")
        .map((part) => ({ id: part.call_id, name: part.name, arguments: part.arguments })),
      input: result.usage?.input_tokens,
      output: result.usage?.output_tokens,
    }
  }
  const result = await client.chat.completions.stream({ model: "fixture", messages: [] }).finalChatCompletion()
  return {
    id: result.id,
    model: result.model,
    text: result.choices[0].message.content,
    tools: result.choices[0].message.tool_calls?.map((part) => ({
      id: part.id,
      name: part.function.name,
      arguments: part.function.arguments,
    })),
    input: result.usage?.prompt_tokens,
    output: result.usage?.completion_tokens,
  }
}

for (const from of formats) {
  for (const to of formats.filter((to) => to !== from)) {
    test(`${from} to ${to}: SDK reconstructs text, both tools, identity and final usage`, async () => {
      expect(await consume(to, convert(from, to))).toEqual({
        id: "fixture_id",
        model: "fixture_model",
        text: "Hello world",
        tools,
        input: 17,
        output: 9,
      })
    })
  }
  test(`${from}: identical format preserves every source event`, () => {
    const converter = createStreamPartConverter(from, from)
    source(from).forEach((part) => expect(converter(part)).toBe(part))
  })
}

test("parallel converters keep independent stream state", async () => {
  const a = createStreamPartConverter("oa-compat", "anthropic")
  const b = createStreamPartConverter("oa-compat", "anthropic")
  const output = ["", ""]
  source("oa-compat").forEach((part) => {
    output[0] += a(part) + "\n\n"
    output[1] += b(part.replaceAll("fixture_id", "other_id").replaceAll("world", "there")) + "\n\n"
  })
  expect((await consume("anthropic", output[0])).id).toBe("fixture_id")
  expect(await consume("anthropic", output[1])).toMatchObject({ id: "other_id", text: "Hello there" })
})

test("cross-format comments and pings emit no invalid raw source frames", () => {
  const converter = createStreamPartConverter("anthropic", "oa-compat")
  expect(converter(": keepalive")).toBe("")
  expect(converter(frame({ type: "ping" }))).toBe("")
})

for (const to of formats)
  test(`upstream errors stay errors in ${to}`, async () => {
    const from = to === "anthropic" ? "oa-compat" : "anthropic"
    const output = convert(from, to, [
      frame({ type: "error", error: { type: "overloaded_error", message: "fixture overloaded" } }),
    ])
    await expect(consume(to, output)).rejects.toThrow("fixture overloaded")
  })

test("Anthropic incremental callbacks retain the right parallel tool snapshot", async () => {
  const client = new Anthropic({
    apiKey: "fixture",
    fetch: async () => new Response(convert("oa-compat", "anthropic")),
  })
  const snapshots: unknown[] = []
  const ended: string[] = []
  const stream = client.messages.stream({ model: "fixture", messages: [], max_tokens: 100 })
  stream.on("inputJson", (_delta, snapshot) => snapshots.push(snapshot))
  stream.on("contentBlock", (block) => ended.push(block.type === "tool_use" ? block.id : block.type))
  await stream.finalMessage()
  expect(snapshots).toContainEqual({ query: "first" })
  expect(snapshots).toContainEqual({ query: "second" })
  expect(ended).toEqual(["text", "call_a", "call_b"])
})

for (const to of formats.filter((format) => format !== "oa-compat")) {
  test(`EOF flush for ${to} retains usage after finish_reason without duplicating completion`, async () => {
    const converter = createStreamPartConverter("oa-compat", to)
    const text =
      source("oa-compat").slice(0, -1).map(converter).filter(Boolean).join("\n\n") +
      "\n\n" +
      converter.finish() +
      "\n\n"
    expect(await consume(to, text)).toMatchObject({ input: 17, output: 9, tools })
    expect(converter.finish()).toBe("")
    expect(converter("data: [DONE]")).toBe("")
  })
  test(`premature EOF becomes an error in ${to}`, async () => {
    const converter = createStreamPartConverter("oa-compat", to)
    const text = converter(source("oa-compat")[0]) + "\n\n" + converter.finish() + "\n\n"
    await expect(consume(to, text)).rejects.toThrow("before a completion event")
  })
}

function events(text: string) {
  return text
    .split("\n\n")
    .filter(Boolean)
    .map((part) => {
      const data = part
        .split("\n")
        .find((line) => line.startsWith("data:"))
        ?.slice(5)
        .trim()
      return data === "[DONE]" ? { type: "done" } : JSON.parse(data ?? "null")
    })
}

test("Responses sequence numbers and terminal items are complete", () => {
  const values = events(convert("oa-compat", "openai"))
  expect(values.map((value) => value.sequence_number)).toEqual(values.map((_, index) => index))
  expect(values.at(-1)).toMatchObject({
    type: "response.completed",
    response: { status: "completed", error: null, incomplete_details: null },
  })
  expect(values.filter((value) => value.type === "response.output_item.done").map((value) => value.item)).toEqual(
    values.at(-1).response.output,
  )
  expect(
    values.filter((value) => value.type === "response.function_call_arguments.done").map((value) => value.arguments),
  ).toEqual(tools.map((tool) => tool.arguments))
})

test("token limits stay incomplete in Responses and max_tokens in Anthropic", async () => {
  const input = [
    frame({
      id: "limited",
      model: "fixture",
      choices: [{ index: 0, delta: { content: "Partial" }, finish_reason: "length" }],
    }),
    "data: [DONE]",
  ]
  expect(events(convert("oa-compat", "openai", input)).at(-1)).toMatchObject({
    type: "response.incomplete",
    response: { status: "incomplete", incomplete_details: { reason: "max_output_tokens" } },
  })
  expect(
    events(convert("oa-compat", "anthropic", input)).find((value) => value.type === "message_delta").delta.stop_reason,
  ).toBe("max_tokens")
})

test("Responses incomplete source preserves text, cached usage and length reason", async () => {
  const input = source("openai").map((part) =>
    part
      .replaceAll("response.completed", "response.incomplete")
      .replace('"status":"completed"', '"status":"incomplete","incomplete_details":{"reason":"max_output_tokens"}'),
  )
  const result = events(convert("openai", "oa-compat", input))
  expect(result.find((value) => value.choices?.[0]?.finish_reason).choices[0].finish_reason).toBe("length")
  expect(result.find((value) => value.usage).usage).toMatchObject({
    prompt_tokens: 17,
    completion_tokens: 9,
    prompt_tokens_details: { cached_tokens: 5 },
  })
})

test("Anthropic cache creation is included in converted prompt totals", async () => {
  const input = source("anthropic").map((part) =>
    part.replace('"input_tokens":12', '"input_tokens":9,"cache_creation_input_tokens":3'),
  )
  expect(await consume("oa-compat", convert("anthropic", "oa-compat", input))).toMatchObject({ input: 17, output: 9 })
})

test("empty successful output still has a complete lifecycle", async () => {
  const input = [
    frame({ id: "empty", model: "fixture", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }),
    "data: [DONE]",
  ]
  expect(await consume("anthropic", convert("oa-compat", "anthropic", input))).toMatchObject({
    id: "empty",
    text: "",
    tools: [],
  })
  expect(await consume("openai", convert("oa-compat", "openai", input))).toMatchObject({
    id: "empty",
    text: "",
    tools: [],
  })
})

test("fragmented function names are complete before the first tool event", async () => {
  const input = [
    frame({
      id: "fragmented",
      model: "fixture",
      choices: [
        {
          index: 0,
          delta: {
            tool_calls: [{ index: 0, id: "call_name", type: "function", function: { name: "look", arguments: "" } }],
          },
          finish_reason: null,
        },
      ],
    }),
    frame({
      choices: [
        {
          index: 0,
          delta: { tool_calls: [{ index: 0, function: { name: "up", arguments: "{}" } }] },
          finish_reason: "tool_calls",
        },
      ],
    }),
    "data: [DONE]",
  ]
  expect((await consume("anthropic", convert("oa-compat", "anthropic", input))).tools).toEqual([
    { id: "call_name", name: "lookup", arguments: "{}" },
  ])
})

test("Chat refusal text reaches Responses", () => {
  const input = [
    frame({
      id: "refused",
      model: "fixture",
      choices: [{ index: 0, delta: { refusal: "Cannot answer" }, finish_reason: "stop" }],
    }),
    "data: [DONE]",
  ]
  expect(events(convert("oa-compat", "openai", input)).at(-1).response.output[0].content).toEqual([
    { type: "refusal", refusal: "Cannot answer" },
  ])
})

test("multiple completion choices fail explicitly instead of silently losing choices", async () => {
  const input = [
    frame({
      id: "multi",
      model: "fixture",
      choices: [0, 1].map((index) => ({ index, delta: { content: `Choice ${index}` }, finish_reason: "stop" })),
    }),
    "data: [DONE]",
  ]
  await expect(consume("anthropic", convert("oa-compat", "anthropic", input))).rejects.toThrow("multiple choices")
})

test("Responses output indices remain ordered when a later parallel tool receives arguments first", async () => {
  const input = [
    frame({
      id: "ordered",
      model: "fixture",
      choices: [
        {
          index: 0,
          delta: {
            tool_calls: tools.map((tool, index) => ({
              index,
              id: tool.id,
              type: "function",
              function: { name: tool.name, arguments: index === 1 ? tool.arguments : "" },
            })),
          },
          finish_reason: null,
        },
      ],
    }),
    frame({
      choices: [
        {
          index: 0,
          delta: { tool_calls: [{ index: 0, function: { arguments: tools[0].arguments } }] },
          finish_reason: "tool_calls",
        },
      ],
    }),
    "data: [DONE]",
  ]
  expect((await consume("openai", convert("oa-compat", "openai", input))).tools).toEqual(tools)
})
