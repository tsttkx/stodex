import { expect, test } from "bun:test"
import { createOpenAI } from "@ai-sdk/openai"
import type { LanguageModelV3CallOptions } from "@ai-sdk/provider"
import { z } from "zod"

const requestSchema = z.object({
  stream: z.boolean().optional(),
  tools: z.array(z.object({ type: z.string(), name: z.string().optional() })),
  input: z.array(
    z.object({ type: z.string().optional(), name: z.unknown().optional(), call_id: z.string().optional() }),
  ),
  tool_choice: z.object({ type: z.string(), name: z.string().optional() }).optional(),
})

async function collect<T>(stream: ReadableStream<T>) {
  const parts: T[] = []
  const reader = stream.getReader()
  try {
    while (true) {
      const item = await reader.read()
      if (item.done) return parts
      parts.push(item.value)
    }
  } finally {
    reader.releaseLock()
  }
}

function fixture(name: string, providerTool = false) {
  const requests: z.infer<typeof requestSchema>[] = []
  const response = {
    id: "resp_owned",
    object: "response",
    created_at: 1_700_000_000,
    model: "gpt-4.1-mini",
    status: "completed",
    output: providerTool
      ? [
          {
            type: "web_search_call",
            id: "search_owned",
            status: "completed",
            action: { type: "search", query: "owned" },
          },
        ]
      : [{ type: "function_call", id: "fc_owned", call_id: "call_owned", name, arguments: '{"marker":"owned"}' }],
    usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
  }
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      if (new URL(request.url).pathname !== "/v1/responses" || request.method !== "POST")
        return new Response(null, { status: 404 })
      const body = requestSchema.parse(await request.json())
      requests.push(body)
      if (!body.stream) return Response.json(response)
      const events = [
        { type: "response.created", response },
        { type: "response.output_item.added", output_index: 0, item: { ...response.output[0], arguments: "" } },
        ...(!providerTool
          ? [
              {
                type: "response.function_call_arguments.delta",
                item_id: "fc_owned",
                output_index: 0,
                delta: '{"marker":"owned"}',
              },
            ]
          : []),
        { type: "response.output_item.done", output_index: 0, item: { ...response.output[0], status: "completed" } },
        { type: "response.completed", response },
      ]
      return new Response(events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""), {
        headers: { "Content-Type": "text/event-stream" },
      })
    },
  })
  const origin = server.url.origin
  const provider = createOpenAI({
    apiKey: "owned-loopback-fixture",
    baseURL: `${origin}/v1`,
    fetch: Object.assign(
      (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
        const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url)
        if (url.origin !== origin) throw new Error(`Non-owned provider request blocked: ${url.origin}`)
        return fetch(input, init)
      },
      {
        preconnect() {
          throw new Error("Unexpected fixture preconnect")
        },
      },
    ),
  })
  return { requests, model: provider.responses("gpt-4.1-mini"), close: () => server.stop(true) }
}

for (const mode of ["generate", "stream"] as const) {
  for (const name of ["ordinary", "__proto__", "constructor", "toString"]) {
    test(`${mode}: function ${name} survives definition, response, and continuation`, async () => {
      const owned = fixture(name)
      try {
        const options = {
          tools: [
            {
              type: "function" as const,
              name,
              description: `Owned ${name}`,
              inputSchema: { type: "object", properties: { marker: { type: "string" } }, required: ["marker"] },
            },
          ],
          providerOptions: { openai: { store: false } },
          abortSignal: AbortSignal.timeout(5_000),
        } satisfies Omit<LanguageModelV3CallOptions, "prompt">
        const firstOptions = {
          ...options,
          prompt: [{ role: "user" as const, content: [{ type: "text" as const, text: "Use the owned fixture tool" }] }],
        }
        const first =
          mode === "generate"
            ? (await owned.model.doGenerate(firstOptions)).content
            : await collect((await owned.model.doStream(firstOptions)).stream)
        const call = first.find((part) => part.type === "tool-call")
        if (!call || call.type !== "tool-call")
          throw new Error(`Missing controlled function_call: ${JSON.stringify(first)}`)
        const input: unknown = JSON.parse(call.input)
        const continuation = {
          ...options,
          prompt: [
            ...firstOptions.prompt,
            {
              role: "assistant" as const,
              content: [{ type: "tool-call" as const, toolCallId: call.toolCallId, toolName: call.toolName, input }],
            },
            {
              role: "tool" as const,
              content: [
                {
                  type: "tool-result" as const,
                  toolCallId: call.toolCallId,
                  toolName: call.toolName,
                  output: { type: "text" as const, value: "owned result" },
                },
              ],
            },
          ],
        }
        if (mode === "generate") await owned.model.doGenerate(continuation)
        else await collect((await owned.model.doStream(continuation)).stream)
        expect(owned.requests).toHaveLength(2)
        expect(owned.requests[0]?.tools.map((tool) => tool.name)).toEqual([name])
        expect(call.toolName).toBe(name)
        expect(owned.requests[1]?.tools.map((tool) => tool.name)).toEqual([name])
        expect(owned.requests[1]?.input.find((part) => part.type === "function_call")).toMatchObject({
          name,
          call_id: call.toolCallId,
        })
        expect(owned.requests[1]?.input.find((part) => part.type === "function_call_output")).toMatchObject({
          call_id: call.toolCallId,
        })
      } finally {
        await owned.close()
      }
    })

    test(`${mode}: provider alias ${name} maps in both directions`, async () => {
      const owned = fixture(name, true)
      try {
        const options = {
          tools: [{ type: "provider" as const, name, id: "openai.web_search" as const, args: {} }],
          toolChoice: { type: "tool" as const, toolName: name },
          prompt: [{ role: "user" as const, content: [{ type: "text" as const, text: "Use the owned search tool" }] }],
          providerOptions: { openai: { store: false } },
          abortSignal: AbortSignal.timeout(5_000),
        }
        const result =
          mode === "generate"
            ? (await owned.model.doGenerate(options)).content
            : await collect((await owned.model.doStream(options)).stream)
        expect(owned.requests).toHaveLength(1)
        expect(owned.requests[0]?.tools).toEqual([{ type: "web_search" }])
        expect(owned.requests[0]?.tool_choice).toEqual({ type: "web_search" })
        expect(result.find((part) => part.type === "tool-call")).toMatchObject({
          toolName: name,
          providerExecuted: true,
        })
        expect(result.find((part) => part.type === "tool-result")).toMatchObject({ toolName: name })
      } finally {
        await owned.close()
      }
    })
  }
}
