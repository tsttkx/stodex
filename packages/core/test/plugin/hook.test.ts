import { expect } from "bun:test"
import { Hook } from "@opencode-ai/core/hook"
import { PluginV2 } from "@opencode-ai/core/plugin"
import { SessionV2 } from "@opencode-ai/core/session"
import { Effect } from "effect"
import { testEffect } from "../lib/effect"
import { PluginTestLayer } from "./fixture"

const it = testEffect(PluginTestLayer).effect

it("registers Claude SDK callbacks for the plugin scope and removes them on unload", () =>
  Effect.gen(function* () {
    const plugins = yield* PluginV2.Service
    const hooks = yield* Hook.Service
    const seen: Array<{ readonly toolUseID: string | null; readonly hookIndex?: number }> = []
    const compactSeen: Array<{ readonly hook_event_name: string; readonly trigger?: string }> = []
    const pluginID = PluginV2.ID.make("hook-callback-test")

    yield* plugins.add(
      pluginID,
      (context) =>
        context.hook
          .register({
            Stop: [
              {
                hooks: [
                  {
                    type: "callback",
                    callback: (_input, toolUseID, _signal, hookIndex) => {
                      seen.push({ toolUseID, hookIndex })
                      return { decision: "block", reason: "plugin feedback" }
                    },
                  },
                ],
              },
            ],
            PreCompact: [
              {
                matcher: "auto",
                hooks: [
                  {
                    type: "callback",
                    callback: (input) => {
                      compactSeen.push(input)
                      return { systemMessage: "plugin compact instructions" }
                    },
                  },
                ],
              },
            ],
          })
          .pipe(Effect.asVoid),
    )

    expect(hooks.hasStop).toBeTrue()
    expect(
      yield* hooks.stop({
        sessionID: SessionV2.ID.make("ses_plugin_hook"),
        stopHookActive: false,
      }),
    ).toMatchObject({
      blockingErrors: ["plugin feedback"],
      executions: [{ command: "callback", outcome: "blocking" }],
    })
    expect(seen).toMatchObject([{ toolUseID: expect.any(String), hookIndex: 0 }])
    expect(
      yield* hooks.preCompact({
        sessionID: SessionV2.ID.make("ses_plugin_hook"),
        trigger: "manual",
      }),
    ).toMatchObject({ executions: [] })
    expect(
      yield* hooks.preCompact({
        sessionID: SessionV2.ID.make("ses_plugin_hook"),
        trigger: "auto",
      }),
    ).toMatchObject({ newCustomInstructions: "plugin compact instructions" })
    expect(compactSeen).toMatchObject([{ hook_event_name: "PreCompact", trigger: "auto" }])

    yield* plugins.remove(pluginID)
    expect(hooks.hasStop).toBeFalse()
    expect(
      yield* hooks.preCompact({
        sessionID: SessionV2.ID.make("ses_plugin_hook"),
        trigger: "auto",
      }),
    ).toMatchObject({ executions: [] })
  }),
)
