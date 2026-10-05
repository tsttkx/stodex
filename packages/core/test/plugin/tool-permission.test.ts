import { describe, expect } from "bun:test"
import { AgentV2 } from "@opencode-ai/core/agent"
import { PermissionV2 } from "@opencode-ai/core/permission"
import { PluginV2 } from "@opencode-ai/core/plugin"
import { SessionV2 } from "@opencode-ai/core/session"
import { SessionMessage } from "@opencode-ai/core/session/message"
import { ToolRegistry } from "@opencode-ai/core/tool/registry"
import { tool } from "@opencode-ai/plugin/v2/effect"
import { Effect, Layer, Schema } from "effect"
import { testEffect } from "../lib/effect"
import { pluginTestLayer } from "./fixture"

describe("Plugin tool permission rejection", () => {
  ;[
    new PermissionV2.BlockedError({ rules: [] }),
    new PermissionV2.DeclinedError({}),
    new PermissionV2.CorrectedError({ feedback: "Keep the original file" }),
  ].forEach((error) => {
    const it = testEffect(
      pluginTestLayer(
        Layer.mock(PermissionV2.Service, {
          assert: () => Effect.fail(error),
          registerToolCall: () => Effect.void,
          clearToolCall: () => Effect.void,
        }),
      ),
    )

    it.effect(`preserves ${error._tag} in canonical settlement`, () =>
      Effect.gen(function* () {
        const plugins = yield* PluginV2.Service
        const registry = yield* ToolRegistry.Service
        const executions: string[] = []
        yield* plugins.add(PluginV2.ID.make("permission-test"), (context) =>
          context.tool
            .register({
              plugin_echo: tool({
                description: "Echo from a plugin",
                input: Schema.Struct({ text: Schema.String }),
                output: Schema.String,
                execute: (input) =>
                  Effect.sync(() => {
                    executions.push(input.text)
                    return input.text
                  }),
                toModelOutput: ({ output }) => [{ type: "text", text: output }],
              }),
            })
            .pipe(Effect.asVoid),
        )

        const materialized = yield* registry.materialize()
        const result = yield* materialized.settle({
          sessionID: SessionV2.ID.make("ses_plugin_permission"),
          agent: AgentV2.ID.make("build"),
          assistantMessageID: SessionMessage.ID.make("msg_plugin_permission"),
          call: { type: "tool-call", id: "permission-call", name: "plugin_echo", input: { text: "hello" } },
        })
        expect(executions).toEqual([])
        expect(result.output?.structured).toMatchObject({
          kind: "permission_denied",
          source: error instanceof PermissionV2.BlockedError ? "policy" : "user",
        })
        if (error instanceof PermissionV2.CorrectedError) {
          expect(result.result).toMatchObject({ type: "error", value: expect.stringContaining(error.feedback) })
        }
      }),
    )
  })
})
