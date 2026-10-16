import { Effect, Stream } from "effect"
import { LLM, LLMEvent } from "@stodex-ai/llm"
import { OpenAIChat } from "@stodex-ai/llm/protocols"
import { Auth, LLMClient } from "@stodex-ai/llm/route"
import { AppNodeBuilder } from "../../src/effect/app-node-builder"
import { LayerNodePlatform } from "../../src/effect/app-node-platform"
import { Global } from "../../src/global"

await Effect.runPromise(
  LLMClient.stream(
    LLM.request({
      model: OpenAIChat.route
        .with({
          auth: Auth.bearer(Auth.value("shared")),
          endpoint: { baseURL: process.argv[3] },
          http: { concurrency: { max: 1 } },
        })
        .model({ id: "maintenance" }),
      querySource: "session_memory",
      prompt: "Update private notes",
    }),
  ).pipe(
    Stream.runForEach((event) =>
      Effect.sync(() => {
        if (LLMEvent.is.textDelta(event)) process.stdout.write(`text:${event.text}\n`)
        if (LLMEvent.is.toolCall(event)) process.stdout.write(`tool:${event.id}\n`)
      }),
    ),
    Effect.provide(
      AppNodeBuilder.build(LayerNodePlatform.llmClient, [[Global.node, Global.layerWith({ state: process.argv[2] })]]),
    ),
    Effect.timeout("15 seconds"),
  ),
)
