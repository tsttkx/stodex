import { describe, expect } from "bun:test"
import { Effect } from "effect"
import { AgentV2 } from "@opencode-ai/core/agent"
import { Hook } from "@opencode-ai/core/hook"
import { PluginV2 } from "@opencode-ai/core/plugin"
import { PluginHost } from "@opencode-ai/core/plugin/host"
import { PluginPromise } from "@opencode-ai/core/plugin/promise"
import { SessionV2 } from "@opencode-ai/core/session"
import { SessionMessage } from "@opencode-ai/core/session/message"
import { ToolRegistry } from "@opencode-ai/core/tool/registry"
import { define, tool, type Registration } from "@opencode-ai/plugin/v2/promise"
import { Schema } from "effect"
import { testEffect } from "../lib/effect"
import { PluginTestLayer } from "./fixture"

const it = testEffect(PluginTestLayer)

describe("fromPromise", () => {
  it.effect("loads a promise plugin and registers a transform hook", () =>
    Effect.gen(function* () {
      const agents = yield* AgentV2.Service
      const plugin = yield* PluginV2.Service
      const host = yield* PluginHost.make(plugin)

      const promisePlugin = define({
        id: "promise-example",
        setup: async (ctx) => {
          expect(ctx.options.mode).toBe("strict")
          await ctx.agent.transform((draft) => {
            draft.update("reviewer", (item) => {
              item.description = "Reviews code"
              item.mode = "subagent"
            })
          })
        },
      })

      const adapted = PluginPromise.fromPromise(promisePlugin)
      yield* adapted.effect({ ...host, options: { mode: "strict" } })

      expect(yield* agents.get(AgentV2.ID.make("reviewer"))).toMatchObject({
        description: "Reviews code",
        mode: "subagent",
      })
    }),
  )

  it.effect("disposes a hook registration on request", () =>
    Effect.gen(function* () {
      const agents = yield* AgentV2.Service
      const plugin = yield* PluginV2.Service
      const host = yield* PluginHost.make(plugin)

      const promisePlugin = define({
        id: "promise-dispose",
        setup: async (ctx) => {
          const registration = await ctx.agent.transform((draft) => {
            draft.update("temp", (item) => {
              item.description = "temporary"
            })
          })
          await registration.dispose()
        },
      })

      const adapted = PluginPromise.fromPromise(promisePlugin)
      yield* adapted.effect(host)

      expect(yield* agents.get(AgentV2.ID.make("temp"))).toBeUndefined()
    }),
  )

  it.effect("adapts Claude SDK callback registration and disposal", () =>
    Effect.gen(function* () {
      const hooks = yield* Hook.Service
      const plugin = yield* PluginV2.Service
      const host = yield* PluginHost.make(plugin)
      let dispose: (() => Promise<void>) | undefined

      const adapted = PluginPromise.fromPromise(
        define({
          id: "promise-hook",
          setup: async (context) => {
            const registration = await context.hook.register({
              Stop: [
                {
                  hooks: [
                    {
                      type: "callback",
                      callback: () => ({ decision: "block", reason: "promise callback" }),
                    },
                  ],
                },
              ],
            })
            dispose = registration.dispose
          },
        }),
      )
      yield* adapted.effect(host)

      expect(
        yield* hooks.stop({
          sessionID: SessionV2.ID.make("ses_promise_hook"),
          stopHookActive: false,
        }),
      ).toMatchObject({ blockingErrors: ["promise callback"] })
      yield* Effect.promise(() => dispose!())
      expect(hooks.hasStop).toBeFalse()
    }),
  )

  it.effect("adapts Promise plugin tools into the canonical scoped registry", () =>
    Effect.gen(function* () {
      const plugin = yield* PluginV2.Service
      const host = yield* PluginHost.make(plugin)
      const registry = yield* ToolRegistry.Service
      let registration: Registration | undefined
      const adapted = PluginPromise.fromPromise(
        define({
          id: "promise-tool",
          setup: async (context) => {
            registration = await context.tool.register({
              promise_echo: tool({
                description: "Promise echo",
                input: Schema.Struct({ text: Schema.String }),
                output: Schema.Struct({ text: Schema.String }),
                execute: async ({ text }, execution) => ({ text: `${execution.agent}:${text}` }),
                toModelOutput: ({ output }) => [{ type: "text", text: output.text }],
              }),
            })
          },
        }),
      )
      yield* adapted.effect(host)

      const materialized = yield* registry.materialize()
      expect(materialized.definitions).toMatchObject([{ name: "promise_echo", description: "Promise echo" }])
      expect(
        (
          yield* materialized.settle({
            sessionID: SessionV2.ID.make("ses_promise_tool"),
            agent: AgentV2.ID.make("build"),
            assistantMessageID: SessionMessage.ID.make("msg_promise_tool"),
            call: { type: "tool-call", id: "call-promise-tool", name: "promise_echo", input: { text: "hello" } },
          })
        ).result,
      ).toEqual({ type: "text", value: "build:hello" })

      yield* Effect.promise(() => registration!.dispose())
      expect((yield* registry.materialize()).definitions).toEqual([])
    }),
  )
})
