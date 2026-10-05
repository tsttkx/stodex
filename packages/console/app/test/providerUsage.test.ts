import { describe, expect, test } from "bun:test"
import type { ZenData } from "@opencode-ai/console-core/model.js"
import type { ProviderHelper } from "../src/routes/zen/util/provider/provider"
import { anthropicHelper } from "../src/routes/zen/util/provider/anthropic"
import { googleHelper } from "../src/routes/zen/util/provider/google"
import { oaCompatHelper } from "../src/routes/zen/util/provider/openai-compatible"
import { openaiHelper } from "../src/routes/zen/util/provider/openai"

const providers = {
  anthropic: anthropicHelper({ reqModel: "claude-haiku-4-5", providerModel: "claude-haiku-4-5" }),
  google: googleHelper({ reqModel: "gemini-3-flash", providerModel: "gemini-3-flash" }),
  openai: openaiHelper({ reqModel: "gpt-5", providerModel: "gpt-5" }),
  "oa-compat": oaCompatHelper({ reqModel: "gpt-5-nano", providerModel: "gpt-5-nano" }),
} satisfies Record<ZenData.Format, ReturnType<ProviderHelper>>

describe("provider usage extraction", () => {
  test("extracts Google non-stream usage metadata", () => {
    const usage = providers.google.extractUsage({
      usageMetadata: {
        promptTokenCount: 10,
        candidatesTokenCount: 3,
        thoughtsTokenCount: 2,
        cachedContentTokenCount: 4,
      },
    })

    expect(providers.google.normalizeUsage(usage)).toEqual({
      inputTokens: 6,
      outputTokens: 3,
      reasoningTokens: 2,
      cacheReadTokens: 4,
      cacheWrite5mTokens: undefined,
      cacheWrite1hTokens: undefined,
    })
  })

  test("parses Google stream usage metadata", () => {
    const usageParser = providers.google.createUsageParser()
    usageParser.parse(
      'data: {"usageMetadata":{"promptTokenCount":10,"candidatesTokenCount":3,"thoughtsTokenCount":2,"cachedContentTokenCount":4}}',
    )

    expect(providers.google.normalizeUsage(usageParser.retrieve())).toEqual({
      inputTokens: 6,
      outputTokens: 3,
      reasoningTokens: 2,
      cacheReadTokens: 4,
      cacheWrite5mTokens: undefined,
      cacheWrite1hTokens: undefined,
    })
  })

  test("extracts nested OpenAI Responses usage", () => {
    expect(
      providers.openai.extractUsage({
        response: {
          usage: {
            input_tokens: 5,
            output_tokens: 7,
          },
        },
      }),
    ).toEqual({
      input_tokens: 5,
      output_tokens: 7,
    })
  })

  test.each(Object.keys(providers) as (keyof typeof providers)[])(
    "%s ignores SSE comments and malformed JSON without breaking the response",
    (name) => {
      const parser = providers[name].createUsageParser()
      for (const part of ["", ": keepalive", "event: ping", "data: null", "event: ping\ndata: {", "data: [DONE]"])
        expect(() => parser.parse(part)).not.toThrow()
      expect(parser.retrieve()).toBeUndefined()
    },
  )

  test.each(["data:", "data: "])("Chat usage accepts %s field spacing and CRLF metadata", (prefix) => {
    const parser = providers["oa-compat"].createUsageParser()
    parser.parse(
      `: keepalive\r\nid: fixture\r\n${prefix}{"choices":[],"usage":{"prompt_tokens":10,"completion_tokens":3}}`,
    )
    expect(parser.retrieve()).toEqual({ prompt_tokens: 10, completion_tokens: 3 })
  })
  test("Google usage accepts an event label before data", () => {
    const parser = providers.google.createUsageParser()
    parser.parse('event: message\r\ndata:{"usageMetadata":{"promptTokenCount":10,"candidatesTokenCount":3}}')
    expect(parser.retrieve()).toEqual({ promptTokenCount: 10, candidatesTokenCount: 3 })
  })
  test("Anthropic merges multiline SSE usage without depending on event line position", () => {
    const parser = providers.anthropic.createUsageParser()
    parser.parse('data:{"type":"message_start",\ndata:"message":{"usage":{"input_tokens":10,"output_tokens":1}}}')
    parser.parse('id: fixture\r\nevent: message_delta\r\ndata:{"type":"message_delta","usage":{"output_tokens":3}}')
    expect(parser.retrieve()).toMatchObject({ input_tokens: 10, output_tokens: 3 })
  })
  test.each(["response.completed", "response.incomplete"])("Responses %s records usage from data-only SSE", (type) => {
    const parser = providers.openai.createUsageParser()
    parser.parse(`data:${JSON.stringify({ type, response: { usage: { input_tokens: 10, output_tokens: 3 } } })}`)
    expect(parser.retrieve()).toEqual({ input_tokens: 10, output_tokens: 3 })
  })
})
