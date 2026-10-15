import { expect, test } from "bun:test"
import { LLM, Message, Model, ToolResultValue } from "@stodex-ai/llm"
import { OpenAIChat } from "@stodex-ai/llm/protocols/openai-chat"
import {
  estimateRequestTokens,
  estimateToolResultTokens,
  IMAGE_TOKEN_ALLOWANCE,
} from "../src/session/request-token-estimate"
import { SessionCompaction } from "../src/session/compaction"

const model = Model.make({
  id: "image-test",
  provider: "test",
  route: OpenAIChat.route.with({ limits: { context: 272_000, output: 16_384 } }),
})
const image = (size: number) => ({
  type: "file" as const,
  mime: "image/png",
  uri: `data:image/png;base64,${"A".repeat(size)}`,
})
const request = (size: number) =>
  LLM.request({
    model,
    messages: [
      Message.make({
        role: "tool",
        content: [
          {
            type: "tool-result",
            id: "pdf",
            name: "pdf_render_pages",
            result: { type: "content", value: [image(size), image(size), image(size), image(size)] },
          },
        ],
      }),
    ],
    tools: [],
  })

test("four PDF images do not count encoded bytes as text or hit a 272k blocking limit", () => {
  const large = request(500_000)
  expect(estimateRequestTokens(large)).toBe(estimateRequestTokens(request(100)))
  expect(estimateRequestTokens(large)).toBeGreaterThanOrEqual(4 * IMAGE_TOKEN_ALLOWANCE)
  expect(estimateRequestTokens(large)).toBeLessThan(20_000)
  expect(SessionCompaction.isAtBlockingLimit({ auto: false, model, request: large })).toBe(false)
  expect(large.messages[0].content[0]).toMatchObject({
    result: { value: [image(500_000), image(500_000), image(500_000), image(500_000)] },
  })
})

test("user image data and tool image results receive the same allowance independent of encoding size", () => {
  const user = (data: string | Uint8Array) =>
    LLM.request({
      model,
      messages: [Message.make({ role: "user", content: [{ type: "media", mediaType: "image/png", data }] })],
    })
  expect(estimateRequestTokens(user("A".repeat(900_000)))).toBe(estimateRequestTokens(user(new Uint8Array(600_000))))
  expect(estimateToolResultTokens(ToolResultValue.make([image(900_000)], "content"))).toBe(
    estimateToolResultTokens(ToolResultValue.make([image(50)], "content")),
  )
})

test("large text and JSON tool results retain their full token cost", () => {
  const text = "A".repeat(1_200_000)
  expect(
    SessionCompaction.isAtBlockingLimit({
      auto: false,
      model,
      request: LLM.request({ model, messages: [Message.user(text)] }),
    }),
  ).toBe(true)
  expect(estimateToolResultTokens({ type: "text", value: text })).toBeGreaterThanOrEqual(300_000)
  expect(estimateToolResultTokens({ type: "json", value: image(1_200_000) })).toBeGreaterThanOrEqual(300_000)
})
