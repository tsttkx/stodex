import { expect } from "bun:test"
import path from "node:path"
import { AppNodeBuilder } from "@stodex-ai/core/effect/app-node-builder"
import { LayerNode } from "@stodex-ai/core/effect/layer-node"
import { Ripgrep } from "@stodex-ai/core/ripgrep"
import { SessionProjector } from "@stodex-ai/core/session/projector"
import { SessionV1 } from "@stodex-ai/core/v1/session"
import { Effect, Layer } from "effect"
import { Session } from "@/session/session"
import { SessionPrompt } from "@/session/prompt"
import { testEffect } from "../lib/effect"
import { TestLLMServer } from "../lib/llm-server"
import { testProviderConfig } from "../lib/test-provider"

const it = testEffect(Layer.merge(
  AppNodeBuilder.build(LayerNode.group([SessionPrompt.node, Session.node, SessionProjector.node, Ripgrep.node])),
  TestLLMServer.layer,
))

it.instance("stores the result of a locally streamed StructuredOutput tool call", () => Effect.gen(function* () {
  const llm = yield* TestLLMServer
  const sessions = yield* Session.Service
  const prompts = yield* SessionPrompt.Service
  const session = yield* sessions.create({ title: "Local structured output" })
  yield* llm.tool("StructuredOutput", { answer: 42 })
  const result = yield* prompts.prompt({
    sessionID: session.id,
    parts: [{ type: "text", text: "Return the structured answer." }],
    format: new SessionV1.OutputFormatJsonSchema({
      type: "json_schema",
      schema: { type: "object", properties: { answer: { type: "integer" } }, required: ["answer"] },
      retryCount: 0,
    }),
  })
  expect(result.info).toMatchObject({ role: "assistant", structured: { answer: 42 } })
  expect((yield* sessions.messages({ sessionID: session.id })).map((message) => message.info)).toContainEqual(result.info)
  expect(yield* llm.inputs).toContainEqual(expect.objectContaining({
    tools: expect.arrayContaining([expect.objectContaining({
      function: expect.objectContaining({ name: "StructuredOutput" }),
    })]),
  }))
}), {
  git: true,
  init: (directory) => Effect.gen(function* () {
    const llm = yield* TestLLMServer
    yield* Effect.promise(() => Bun.write(path.join(directory, "stodex.json"), JSON.stringify({
      ...testProviderConfig(llm.url),
      model: "test/test-model",
      autoMemoryEnabled: false,
    })))
  }),
}, 45_000)
