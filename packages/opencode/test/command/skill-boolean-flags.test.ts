import path from "node:path"
import { expect } from "bun:test"
import { Effect, Layer } from "effect"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { CrossSpawnSpawner } from "@opencode-ai/core/cross-spawn-spawner"
import { Command } from "../../src/command"
import { Skill } from "../../src/skill"
import { TestInstance, testInstanceStoreLayer } from "../fixture/fixture"
import { testEffect } from "../lib/effect"

const it = testEffect(
  Layer.mergeAll(
    LayerNode.compile(LayerNode.group([Command.node, Skill.node])),
    LayerNode.compile(CrossSpawnSpawner.node),
    testInstanceStoreLayer,
  ),
)

for (const spelling of ["yes", "ON", "1", '"TRUE"', '"Yes"', '"1"']) {
  it.instance(
    `legacy skill ${spelling} flags keep the manual command and block model invocation`,
    () =>
      Effect.gen(function* () {
        const active = yield* TestInstance
        const commands = yield* Command.Service
        const skills = yield* Skill.Service
        yield* Effect.promise(() =>
          Bun.write(
            path.join(active.directory, ".stodex", "skills", "manual-flags", "SKILL.md"),
            `---\nname: manual-flags\ndescription: Manual only\ndisable-model-invocation: ${spelling}\nuser-invocable: ${spelling}\n---\nManual body`,
          ),
        )
        expect((yield* skills.require("manual-flags")).mode).toBe("user-only")
        expect((yield* commands.get("manual-flags"))?.source).toBe("skill")
        expect((yield* commands.list()).some((command) => command.name === "manual-flags")).toBe(true)
        expect((yield* skills.available()).some((skill) => skill.name === "manual-flags")).toBe(false)
      }),
    { git: true },
  )
}
