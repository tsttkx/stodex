import path from "node:path"
import { expect } from "bun:test"
import { Effect } from "effect"
import { AgentV2 } from "@opencode-ai/core/agent"
import { AppNodeBuilder } from "@opencode-ai/core/effect/app-node-builder"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { FSUtil } from "@opencode-ai/core/fs-util"
import { CrossSpawnSpawner } from "@opencode-ai/core/cross-spawn-spawner"
import { Global } from "@opencode-ai/core/global"
import { Location } from "@opencode-ai/core/location"
import { AbsolutePath } from "@opencode-ai/core/schema"
import { SessionV2 } from "@opencode-ai/core/session"
import { SessionExecution } from "@opencode-ai/core/session/execution"
import { SessionExecutionLocal } from "@opencode-ai/core/session/execution/local"
import { SessionMessage } from "@opencode-ai/core/session/message"
import { ToolRegistry } from "@opencode-ai/core/tool/registry"
import { ConfigV2Tool } from "../../src/tool/config-v2"
import { tmpdirScoped } from "../fixture/fixture"
import { testEffect } from "../lib/effect"

const it = testEffect(AppNodeBuilder.build(LayerNode.group([FSUtil.node, CrossSpawnSpawner.node])))

function withConfig<A, E, R>(
  run: (input: {
    file: string
    execute: (input: { setting: string; value?: string | boolean }) => Effect.Effect<ToolRegistry.Settlement, unknown>
  }) => Effect.Effect<A, E, R>,
) {
  return Effect.gen(function* () {
    const directory = yield* tmpdirScoped()
    const config = path.join(directory, "config")
    const fs = yield* FSUtil.Service
    yield* fs.makeDirectory(config)
    return yield* Effect.gen(function* () {
      const sessions = yield* SessionV2.Service
      const registry = yield* ToolRegistry.Service
      const agents = yield* AgentV2.Service
      yield* agents.transform((draft) =>
        draft.update(AgentV2.ID.make("build"), (agent) => {
          agent.permissions = [{ action: "*", resource: "*", effect: "allow" }]
        }),
      )
      const session = yield* sessions.create({
        location: { directory: AbsolutePath.make(directory) },
        agent: AgentV2.ID.make("build"),
        permissions: [{ action: "*", resource: "*", effect: "allow" }],
      })
      const materialized = yield* registry.materialize()
      return yield* run({
        file: path.join(config, "tui.json"),
        execute: (input) =>
          materialized.settle({
            sessionID: session.id,
            agent: AgentV2.ID.make("build"),
            assistantMessageID: SessionMessage.ID.create(),
            call: { type: "tool-call", id: "config", name: "Config", input },
          }),
      })
    }).pipe(
      Effect.provide(
        AppNodeBuilder.build(LayerNode.group([ConfigV2Tool.node, ToolRegistry.node, SessionV2.node, AgentV2.node]), [
          [
            Global.node,
            Global.layerWith({ config, data: path.join(directory, "data"), state: path.join(directory, "state") }),
          ],
          [Location.node, Location.boundNode(Location.Ref.make({ directory: AbsolutePath.make(directory) }))],
          [SessionExecution.node, SessionExecutionLocal.node],
        ]),
      ),
    )
  })
}

for (const setting of ["constructor", "toString", "__proto__"]) {
  it.live(`rejects inherited setting ${setting}`, () =>
    withConfig(({ execute }) =>
      Effect.gen(function* () {
        const result = yield* execute({ setting })
        expect(result.output?.structured).toMatchObject({ success: false, error: `Unknown setting: "${setting}"` })
      }),
    ),
  )
}

for (const text of ['{"theme":"dark",', "[]", "null"]) {
  it.live(`preserves invalid existing theme configuration: ${text}`, () =>
    withConfig(({ file, execute }) =>
      Effect.gen(function* () {
        yield* Effect.promise(() => Bun.write(file, text))
        const result = yield* execute({ setting: "theme", value: "light" })
        expect(result.result.type).toBe("error")
        expect(yield* Effect.promise(() => Bun.file(file).text())).toBe(text)
      }),
    ),
  )
}

it.live("updates theme while preserving other configuration", () =>
  withConfig(({ file, execute }) =>
    Effect.gen(function* () {
      yield* Effect.promise(() => Bun.write(file, JSON.stringify({ theme: "dark", keybinds: { leader: "ctrl+x" } })))
      const result = yield* execute({ setting: "theme", value: "light" })
      expect(result.result).toMatchObject({ type: "text" })
      expect(result.output?.structured).toMatchObject({ success: true, previousValue: "dark", newValue: "light" })
      expect(yield* Effect.promise(() => Bun.file(file).json())).toEqual({
        theme: "light",
        keybinds: { leader: "ctrl+x" },
      })
    }),
  ),
)

it.live("creates a missing theme configuration", () =>
  withConfig(({ file, execute }) =>
    Effect.gen(function* () {
      const result = yield* execute({ setting: "theme", value: "dark" })
      expect(result.result).toMatchObject({ type: "text" })
      expect(result.output?.structured).toMatchObject({ success: true, newValue: "dark" })
      expect(yield* Effect.promise(() => Bun.file(file).json())).toEqual({ theme: "dark" })
    }),
  ),
)
