import { expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { spawn } from "node:child_process"
import { Effect, Schema } from "effect"
import { LLM } from "@stodex-ai/llm"
import { OpenAIChat } from "@stodex-ai/llm/protocols"
import { Auth, LLMClient } from "@stodex-ai/llm/route"
import { AppNodeBuilder } from "../src/effect/app-node-builder"
import { LayerNodePlatform } from "../src/effect/app-node-platform"
import { Global } from "../src/global"

test("production V2 layer admits full HTTP streams across aliases and endpoints", async () => {
  const directory = mkdtempSync(path.join(os.tmpdir(), "stodex-capacity-http-"))
  const counts = { active: 0, peak: 0, attempts: 0, cancelled: 0 }
  const batch = { max: 1, started: false, pending: new Set<() => void>() }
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
      const pending = { timer: undefined as ReturnType<typeof setTimeout> | undefined }
      const schedule = () => {
        pending.timer = setTimeout(complete, 70)
      }
      let complete: () => void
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
            complete = () => {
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
            }
            if (batch.started) return schedule()
            // Hold the first cohort until it fills capacity, independently of
            // CPU timing or cancellation of an early background request.
            batch.pending.add(schedule)
            if (batch.pending.size < batch.max) return
            batch.started = true
            batch.pending.forEach((start) => start())
            batch.pending.clear()
          },
          cancel() {
            batch.pending.delete(schedule)
            clearTimeout(pending.timer)
            counts.active--
            counts.cancelled++
          },
        }),
        { headers: { "content-type": "text/event-stream" } },
      )
    },
  })
  try {
    for (const max of [1, 4]) {
      counts.peak = 0
      batch.max = max
      batch.started = false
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
    expect(counts.attempts - counts.cancelled).toBe(16)
    expect(bodies.every((body) => !("concurrency" in body))).toBe(true)
    expect(new Set(bodies.map((body) => body.model)).size).toBe(8)
  } finally {
    await server.stop(true)
    rmSync(directory, { recursive: true, force: true })
  }
}, 15_000)

test("a new host interrupts old-host maintenance, sends foreground after socket close, then resumes maintenance", async () => {
  const directory = mkdtempSync(path.join(os.tmpdir(), "stodex-preemption-http-"))
  const order: string[] = []
  const state = { active: 0, peak: 0, background: 0, start: 0, foreground: 0 }
  const ready = Promise.withResolvers<void>()
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const body = Schema.decodeUnknownSync(Schema.Struct({ model: Schema.String }))(await request.json())
      const background = body.model === "maintenance"
      const index = background ? ++state.background : 0
      const label = background ? `maintenance:${index}` : "foreground"
      order.push(label)
      state.peak = Math.max(state.peak, ++state.active)
      if (!background) state.foreground = performance.now()
      const encode = (delta: object, finish: string | null = null) =>
        new TextEncoder().encode(
          `data: ${JSON.stringify({
            id: label,
            object: "chat.completion.chunk",
            created: 0,
            model: body.model,
            choices: [{ index: 0, delta, finish_reason: finish }],
          })}\n\n`,
        )
      return new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(encode({ role: "assistant", content: index === 1 ? "discarded" : label }))
            if (index === 1) {
              ready.resolve()
              return
            }
            if (background)
              controller.enqueue(
                encode({
                  tool_calls: [
                    { index: 0, id: "committed-edit", type: "function", function: { name: "edit", arguments: "{}" } },
                  ],
                }),
              )
            controller.enqueue(encode({}, background ? "tool_calls" : "stop"))
            state.active--
            controller.close()
          },
          cancel() {
            state.active--
            order.push(`closed:${label}`)
          },
        }),
        { headers: { "content-type": "text/event-stream" } },
      )
    },
  })
  const child = spawn(
    process.execPath,
    [path.join(import.meta.dir, "fixtures/request-preemption-worker.ts"), directory, server.url.toString()],
    { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] },
  )
  const output: string[] = []
  const errors: string[] = []
  child.stdout.on("data", (data) => output.push(String(data)))
  child.stderr.on("data", (data) => errors.push(String(data)))
  const exited = new Promise<number | null>((resolve, reject) => {
    child.once("error", reject)
    child.once("exit", resolve)
  })
  try {
    await Promise.race([
      ready.promise,
      exited.then((code) => {
        throw new Error(`Worker exited: ${code}\n${errors.join("")}`)
      }),
    ])
    state.start = performance.now()
    const response = await Effect.runPromise(
      LLMClient.generate(
        LLM.request({
          model: OpenAIChat.route
            .with({
              auth: Auth.bearer(Auth.value("shared")),
              endpoint: { baseURL: server.url.toString() },
              http: { concurrency: { max: 1 } },
            })
            .model({ id: "foreground" }),
          querySource: "repl_main_thread",
          prompt: "How long until New Year?",
        }),
      ).pipe(
        Effect.provide(
          AppNodeBuilder.build(LayerNodePlatform.llmClient, [[Global.node, Global.layerWith({ state: directory })]]),
        ),
      ),
    )
    expect(response.text).toBe("foreground")
    expect(await exited).toBe(0)
    expect(state.peak).toBe(1)
    expect(order).toEqual(["maintenance:1", "closed:maintenance:1", "foreground", "maintenance:2"])
    expect(output.join("")).not.toContain("discarded")
    expect(output.join("").match(/tool:committed-edit/g)).toHaveLength(1)
    expect(output.join("")).toContain("text:maintenance:2")
    expect(state.foreground - state.start).toBeLessThan(5000)
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill()
    await exited.catch(() => undefined)
    await server.stop(true)
    rmSync(directory, { recursive: true, force: true })
  }
}, 30_000)
