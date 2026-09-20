import { describe, expect } from "bun:test"
import { LLM, SystemPart } from "@opencode-ai/llm"
import { OpenAIChat } from "@opencode-ai/llm/protocols"
import { PluginV2 } from "@opencode-ai/core/plugin"
import { PluginPromise } from "@opencode-ai/core/plugin/promise"
import { SessionPlugin } from "@opencode-ai/core/plugin/session"
import { Location } from "@opencode-ai/core/location"
import { Effect } from "effect"
import { testEffect } from "../lib/effect"
import { PluginTestLayer } from "./fixture"

const it = testEffect(PluginTestLayer)

const request = () =>
  LLM.request({
    model: OpenAIChat.route
      .with({
        generation: { maxTokens: 100, temperature: 1 },
        providerOptions: { openai: { store: false, metadata: { route: true } } },
      })
      .model({
        id: "gpt-test",
        defaults: {
          generation: { maxTokens: 200, topP: 0.8 },
          providerOptions: { openai: { metadata: { model: true } } },
        },
      }),
    system: [SystemPart.make("base"), SystemPart.make("context")],
    prompt: "hello",
    generation: { topK: 42 },
    providerOptions: { openai: { metadata: { request: true } } },
    http: { headers: { "x-request": "request" } },
  })

const transform = (value = request()) =>
  Effect.gen(function* () {
    const location = yield* Location.Service
    const session = yield* SessionPlugin.Service
    return yield* session.at(location).transformRequest({
      sessionID: "ses_plugin",
      agent: "build",
      variant: "fast",
      message: { id: "msg_plugin", prompt: { text: "hello" } },
      request: value,
    })
  })

describe("SessionPlugin", () => {
  it.effect("unloading a plugin preserves another registration of the same session callback", () =>
    Effect.gen(function* () {
      const plugins = yield* PluginV2.Service
      let calls = 0
      const callback = () => {
        calls++
      }
      const first = PluginV2.ID.make("shared-callback-first")
      const second = PluginV2.ID.make("shared-callback-second")
      yield* plugins.add(first, (host) => host.session.system(callback).pipe(Effect.asVoid))
      yield* plugins.add(second, (host) => host.session.system(callback).pipe(Effect.asVoid))
      yield* transform()
      expect(calls).toBe(2)
      yield* plugins.remove(first)
      yield* transform()
      expect(calls).toBe(3)
      yield* plugins.remove(second)
      yield* transform()
      expect(calls).toBe(3)
    }),
  )

  it.effect("runs V1 message, system, parameter, and header transforms in order", () =>
    Effect.gen(function* () {
      const plugins = yield* PluginV2.Service
      const order: string[] = []

      yield* plugins.add(PluginV2.ID.make("session-first"), (host) =>
        Effect.gen(function* () {
          yield* host.session.messages((event) => {
            order.push("messages:first")
            event.messages.push({ role: "user", content: [{ type: "text", text: "first message" }] })
          })
          yield* host.session.system((event) => {
            order.push("system:first")
            event.system.push("first system")
          })
          yield* host.session.params((event) => {
            order.push("params:first")
            event.temperature = 0.25
            event.options.first = true
          })
          yield* host.session.headers((event) => {
            order.push("headers:first")
            event.headers["x-plugin"] = "first"
          })
        }),
      )
      yield* plugins.add(PluginV2.ID.make("session-second"), (host) =>
        Effect.gen(function* () {
          yield* host.session.messages((event) => {
            order.push("messages:second")
            expect(event.messages.at(-1)?.content).toEqual([{ type: "text", text: "first message" }])
            event.messages.push({ role: "user", content: [{ type: "text", text: "second message" }] })
          })
          yield* host.session.system((event) => {
            order.push("system:second")
            expect(event.system.at(-1)).toBe("first system")
            event.system.push("second system")
          })
          yield* host.session.params((event) => {
            order.push("params:second")
            expect(event.temperature).toBe(0.25)
            expect(event.options.first).toBe(true)
            event.topP = 0.5
            event.options.second = true
          })
          yield* host.session.headers((event) => {
            order.push("headers:second")
            expect(event.headers["x-plugin"]).toBe("first")
            event.headers["x-plugin"] = "second"
          })
        }),
      )

      const output = yield* transform()

      expect(order).toEqual([
        "messages:first",
        "messages:second",
        "system:first",
        "system:second",
        "params:first",
        "params:second",
        "headers:first",
        "headers:second",
      ])
      expect(output.messages.slice(-2).map((message) => message.content)).toEqual([
        [{ type: "text", text: "first message" }],
        [{ type: "text", text: "second message" }],
      ])
      expect(output.system.map((part) => part.text)).toEqual(["base", "context\nfirst system\nsecond system"])
      expect(output.generation).toMatchObject({ maxTokens: 200, temperature: 0.25, topP: 0.5, topK: 42 })
      expect(output.providerOptions).toEqual({
        openai: {
          store: false,
          metadata: { route: true, model: true, request: true },
          first: true,
          second: true,
        },
      })
      expect(output.http?.headers).toEqual({ "x-request": "request", "x-plugin": "second" })
      expect(output.model.route.defaults.generation).toBeUndefined()
      expect(output.model.defaults?.generation).toBeUndefined()
    }),
  )

  it.effect("disposes one registration without disturbing later registrations", () =>
    Effect.gen(function* () {
      const session = yield* SessionPlugin.Service
      const location = yield* Location.Service
      const bound = session.at(location)
      const first = yield* bound.hook.headers((event) => {
        event.headers.first = "yes"
      })
      yield* bound.hook.headers((event) => {
        event.headers.second = "yes"
      })

      yield* first.dispose
      yield* first.dispose
      expect((yield* transform()).http?.headers).toEqual({ "x-request": "request", second: "yes" })
    }),
  )

  it.effect("removes Promise session hooks when the plugin unloads", () =>
    Effect.gen(function* () {
      const plugins = yield* PluginV2.Service
      const plugin = PluginPromise.fromPromise({
        id: "promise-session",
        setup: async (host) => {
          await host.session.headers((event) => {
            event.headers["x-promise"] = "loaded"
          })
        },
      })
      yield* plugins.add(PluginV2.ID.make(plugin.id), plugin.effect)

      expect((yield* transform()).http?.headers?.["x-promise"]).toBe("loaded")

      yield* plugins.remove(PluginV2.ID.make(plugin.id))
      const input = request()
      expect(yield* transform(input)).toBe(input)
    }),
  )
})
