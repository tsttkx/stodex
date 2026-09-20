import { expect } from "bun:test"
import { Hook } from "@opencode-ai/core/hook"
import { PluginV2 } from "@opencode-ai/core/plugin"
import { SessionV2 } from "@opencode-ai/core/session"
import { Effect } from "effect"
import type { HookCallback } from "@opencode-ai/plugin/v2/effect"
import { testEffect } from "../lib/effect"
import { PluginTestLayer } from "./fixture"

const it = testEffect(PluginTestLayer).effect

it("runs every extended plugin lifecycle callback and disposes them on unload", () =>
  Effect.gen(function* () {
    const plugins = yield* PluginV2.Service
    const hooks = yield* Hook.Service
    const sessionID = SessionV2.ID.make("ses_plugin_extended_hooks")
    const seen: string[] = []
    const calls: Partial<Record<Hook.Event, Effect.Effect<unknown>>> = {
      Notification: hooks.notification!({ sessionID, message: "notice", notificationType: "test" }),
      Setup: hooks.setup!({ sessionID, trigger: "init" }),
      StopFailure: hooks.stopFailure!({ sessionID, error: "test" }),
      SubagentStart: hooks.subagentStart!({ sessionID, agentID: "child", agentType: "general" }),
      SubagentStop: hooks.subagentStop!({
        sessionID,
        agentID: "child",
        agentType: "general",
        agentTranscriptPath: "child.jsonl",
        stopHookActive: false,
      }),
      SessionEnd: hooks.sessionEnd!({ sessionID, reason: "other" }),
      ConfigChange: hooks.configChange!({ sessionID, source: "project_settings" }),
      InstructionsLoaded: hooks.instructionsLoaded!({
        sessionID,
        filePath: "AGENTS.md",
        memoryType: "Project",
        loadReason: "session_start",
      }),
      CwdChanged: hooks.cwdChanged!({ sessionID, oldCwd: "old", newCwd: "new" }),
      Elicitation: hooks.elicitation!({ sessionID, serverName: "local", message: "test" }),
      ElicitationResult: hooks.elicitationResult!({ sessionID, serverName: "local", action: "cancel" }),
      FileChanged: hooks.fileChanged!({ sessionID, filePath: "example.ts", event: "change" }),
      WorktreeCreate: hooks.worktreeCreate!({ sessionID, name: "example" }),
      WorktreeRemove: hooks.worktreeRemove!({ sessionID, worktreePath: "example" }),
      TeammateIdle: hooks.teammateIdle!({ sessionID, teammateName: "example", teamName: "local" }),
    }
    const callback: HookCallback = {
      type: "callback",
      callback: (input) => {
        seen.push(input.hook_event_name)
        return {}
      },
    }
    const pluginID = PluginV2.ID.make("extended-hook-test")
    yield* plugins.add(pluginID, (context) =>
      context.hook
        .register(Object.fromEntries(Object.keys(calls).map((event) => [event, [{ hooks: [callback] }]])))
        .pipe(Effect.asVoid),
    )
    for (const call of Object.values(calls)) yield* call
    expect(seen).toEqual(Object.keys(calls))
    yield* plugins.remove(pluginID)
    seen.length = 0
    for (const call of Object.values(calls)) yield* call
    expect(seen).toEqual([])
  }))

it("registers Claude SDK callbacks for the plugin scope and removes them on unload", () =>
  Effect.gen(function* () {
    const plugins = yield* PluginV2.Service
    const hooks = yield* Hook.Service
    const seen: Array<{ readonly toolUseID: string | null; readonly hookIndex?: number }> = []
    const compactSeen: Array<{ readonly hook_event_name: string; readonly trigger?: string }> = []
    const pluginID = PluginV2.ID.make("hook-callback-test")

    yield* plugins.add(pluginID, (context) =>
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
  }))
