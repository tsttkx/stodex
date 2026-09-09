import { expect } from "bun:test"
import { Effect, Layer } from "effect"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { CrossSpawnSpawner } from "@opencode-ai/core/cross-spawn-spawner"
import { Command } from "../../src/command"
import { testInstanceStoreLayer } from "../fixture/fixture"
import { testEffect } from "../lib/effect"

const it = testEffect(
  Layer.mergeAll(LayerNode.compile(Command.node), LayerNode.compile(CrossSpawnSpawner.node), testInstanceStoreLayer),
)

it.instance(
  "registers the ultracode slash skill with workflow instructions and task arguments",
  () =>
    Effect.gen(function* () {
      const commands = yield* Command.Service
      const command = yield* commands.get("ultracode")
      expect(command?.source).toBe("skill")
      expect((yield* commands.list()).some((item) => item.name === "ultracode")).toBe(true)
      const template = yield* Effect.promise(async () => command?.template)
      expect(template).toContain("Dynamic Workflow Orchestration Playbook")
      expect(template).toContain("$ARGUMENTS")
      expect(template).toContain("explicitly opted into multi-agent orchestration")
      expect(template).toContain("Use `/workflow` to watch live progress")
    }),
  30000,
)
