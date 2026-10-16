import { expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { Effect, Schema } from "effect"
import { LLM } from "@stodex-ai/llm"
import { OpenAIChat } from "@stodex-ai/llm/protocols"
import { Auth, LLMClient } from "@stodex-ai/llm/route"
import { AppNodeBuilder } from "../src/effect/app-node-builder"
import { LayerNodePlatform } from "../src/effect/app-node-platform"
import { Global } from "../src/global"

test("production V2 layer admits full HTTP streams across aliases and endpoints", async () => {
  const directory = mkdtempSync(path.join(os.tmpdir(), "stodex-capacity-http-"))
  const counts = { active: 0, peak: 0, attempts: 0 }
  const bodies: Record<string, unknown>[] = []
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const body = Schema.decodeUnknownSync(Schema.Record(Schema.String, Schema.Unknown))(await request.json())
      bodies.push(body)
      counts.attempts++
      counts.peak = Math.max(counts.peak, ++counts.active)
      const encode = (value: unknown) => new TextEncoder().encode(`data: ${JSON.stringify(value)}\n\n`)
      return new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(
              encode({
                id: "reply",
                object: "chat.completion.chunk",
                created: 0,
                model: "test",
                choices: [{ index: 0, delta: { role: "assistant", content: "hello" }, finish_reason: null }],
              }),
            )
            setTimeout(() => {
              controller.enqueue(
                encode({
                  id: "reply",
                  object: "chat.completion.chunk",
                  created: 0,
                  model: "test",
                  choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
                }),
              )
              counts.active--
              controller.close()
            }, 70)
          },
        }),
        { headers: { "content-type": "text/event-stream" } },
      )
    },
  })
  try {
    for (const max of [1, 4]) {
      counts.peak = 0
      const layer = AppNodeBuilder.build(LayerNodePlatform.llmClient, [
        [Global.node, Global.layerWith({ state: path.join(directory, String(max)) })],
      ])
      await Effect.runPromise(
        Effect.all(
          Array.from({ length: 8 }, (_, index) =>
            LLMClient.generate(
              LLM.request({
                model: OpenAIChat.route
                  .with({
                    provider: `alias-${index}`,
                    auth: Auth.bearer(Auth.value("shared")),
                    endpoint: {
                      baseURL: server.url.toString(),
                      path: index % 2 ? "/v1/responses" : "/v1/chat/completions",
                    },
                    http: { concurrency: { max } },
                  })
                  .model({ id: `model-${index}` }),
                prompt: "Hello",
                querySource: index % 2 ? "session_memory" : "repl_main_thread",
              }),
            ),
          ),
          { concurrency: "unbounded" },
        ).pipe(Effect.provide(layer)),
      )
      expect(counts.peak).toBe(max)
    }
    expect(counts.attempts).toBe(16)
    expect(bodies.every((body) => !("concurrency" in body))).toBe(true)
    expect(new Set(bodies.map((body) => body.model)).size).toBe(8)
  } finally {
    await server.stop(true)
    rmSync(directory, { recursive: true, force: true })
  }
}, 15_000)
