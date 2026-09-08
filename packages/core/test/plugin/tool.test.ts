import { describe, expect } from "bun:test"
import { AgentV2 } from "@opencode-ai/core/agent"
import { PluginV2 } from "@opencode-ai/core/plugin"
import { SessionV2 } from "@opencode-ai/core/session"
import { SessionMessage } from "@opencode-ai/core/session/message"
import { ToolRegistry } from "@opencode-ai/core/tool/registry"
import { define, tool, type ToolContext } from "@opencode-ai/plugin/v2/effect"
import { Effect, Schema } from "effect"
import { testEffect } from "../lib/effect"
import { PluginTestLayer } from "./fixture"

const it = testEffect(PluginTestLayer)
const call = {
  sessionID: SessionV2.ID.make("ses_plugin_tool"),
  agent: AgentV2.ID.make("build"),
  assistantMessageID: SessionMessage.ID.make("msg_plugin_tool"),
  call: { type: "tool-call" as const, id: "call-plugin", name: "plugin_echo", input: { text: "hello" } },
}

describe("Plugin tool registration", () => {
  it.effect("uses canonical materialization, deny filtering, execution, and scoped removal", () =>
    Effect.gen(function* () {
      const contexts: ToolContext[] = []
      const plugins = yield* PluginV2.Service
      const registry = yield* ToolRegistry.Service
      yield* plugins.add(
        PluginV2.ID.make("plugin-tool"),
        define({
          id: "plugin-tool",
          effect: (context) =>
            context.tool.register({
              plugin_echo: tool({
                description: "Echo from a plugin",
                input: Schema.Struct({ text: Schema.String }),
                output: Schema.Struct({ text: Schema.String }),
                execute: ({ text }, context) =>
                  Effect.sync(() => contexts.push(context)).pipe(Effect.as({ text: text.toUpperCase() })),
                toModelOutput: ({ output }) => [{ type: "text", text: output.text }],
              }),
            }),
        }).effect,
      )

      const materialized = yield* registry.materialize()
      expect(materialized.definitions).toMatchObject([{ name: "plugin_echo", description: "Echo from a plugin" }])
      expect(yield* registry.materialize([{ action: "plugin_echo", resource: "*", effect: "deny" }])).toMatchObject({
        definitions: [],
      })
      expect((yield* materialized.settle(call)).result).toEqual({ type: "text", value: "HELLO" })
      expect(contexts).toMatchObject([
        {
          sessionID: "ses_plugin_tool",
          messageID: "msg_plugin_tool",
          agent: "build",
        },
      ])

      yield* plugins.remove(PluginV2.ID.make("plugin-tool"))
      expect((yield* materialized.settle(call)).result).toEqual({
        type: "error",
        value: "Stale tool call: plugin_echo",
      })
      expect((yield* registry.materialize()).definitions).toEqual([])
    }),
  )
})
