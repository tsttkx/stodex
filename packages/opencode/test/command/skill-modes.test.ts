import path from "node:path"
import { expect } from "bun:test"
import { Effect, Layer } from "effect"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { CrossSpawnSpawner } from "@opencode-ai/core/cross-spawn-spawner"
import { Command } from "../../src/command"
import { Skill } from "../../src/skill"
import { TestInstance, testInstanceStoreLayer } from "../fixture/fixture"
import { testEffect } from "../lib/effect"

const it = testEffect(Layer.mergeAll(
  LayerNode.compile(LayerNode.group([Command.node, Skill.node])),
  LayerNode.compile(CrossSpawnSpawner.node),
  testInstanceStoreLayer,
))

it.instance("rechecks modes for cached manual commands and legacy model skill calls", () => Effect.gen(function* () {
  const active = yield* TestInstance
  const commands = yield* Command.Service
  const skills = yield* Skill.Service
  expect((yield* commands.get("ultracode"))?.source).toBe("skill")
  for (const mode of ["name-only", "user-only", "off", "on"] as const) {
    yield* Effect.promise(() => Bun.write(path.join(active.directory, ".stodex", "skill-settings.json"), JSON.stringify({ ultracode: mode })))
    expect((yield* commands.get("ultracode")) !== undefined).toBe(mode !== "off")
    expect((yield* commands.list()).some((item) => item.name === "ultracode")).toBe(mode !== "off")
    const available = yield* skills.available()
    expect(available.some((item) => item.name === "ultracode")).toBe(mode === "on" || mode === "name-only")
    expect((yield* skills.require("ultracode")).mode).toBe(mode)
    if (mode === "name-only") {
      const formatted = Skill.fmt(available.filter((item) => item.name === "ultracode"), { verbose: true })
      expect(formatted).toContain("<name>ultracode</name>")
      expect(formatted).not.toContain("<description>")
      expect(formatted).not.toContain("<location>")
    }
  }
}), 30000)
