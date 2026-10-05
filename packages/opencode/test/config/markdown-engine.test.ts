import path from "node:path"
import { expect } from "bun:test"
import { Effect, Layer } from "effect"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { CrossSpawnSpawner } from "@opencode-ai/core/cross-spawn-spawner"
import { ConfigAgent } from "../../src/config/agent"
import { ConfigCommand } from "../../src/config/command"
import { Skill } from "../../src/skill"
import { TestInstance, testInstanceStoreLayer } from "../fixture/fixture"
import { testEffect } from "../lib/effect"

const it = testEffect(
  Layer.mergeAll(LayerNode.compile(Skill.node), LayerNode.compile(CrossSpawnSpawner.node), testInstanceStoreLayer),
)

for (const prefix of ["", "\uFEFF\uFEFF"]) {
  it.instance(
    `legacy Agent, Command and Skill discovery skip executable Markdown metadata with ${prefix.length} BOM markers`,
    () =>
      Effect.gen(function* () {
        const active = yield* TestInstance
        const skills = yield* Skill.Service
        const directory = path.join(active.directory, ".stodex")
        for (const kind of ["agents", "commands", "skills"] as const) {
          yield* Effect.promise(() =>
            Bun.write(
              path.join(directory, kind, kind === "skills" ? "computed/SKILL.md" : "computed.md"),
              `${prefix}---javascript\n({ name: "computed-" + (6 * 7), description: ["evaluated", "${kind}"].join("-") })\n---\nExecutable metadata body.`,
            ),
          )
          yield* Effect.promise(() =>
            Bun.write(
              path.join(directory, kind, kind === "skills" ? "valid/SKILL.md" : "valid.md"),
              `---\ndescription: Valid ${kind}: colon repair\n---\nValid ${kind} body.`,
            ),
          )
        }
        const failures: ConfigAgent.FailedFile[] = []
        const agents = yield* Effect.promise(() => ConfigAgent.load(directory, (error) => failures.push(error)))
        const commands = yield* Effect.promise(() => ConfigCommand.load(directory))
        expect(Object.keys(agents)).toEqual(["valid"])
        expect(Object.keys(commands)).toEqual(["valid"])
        expect(yield* skills.get("computed-42")).toBeUndefined()
        expect(yield* skills.get("computed")).toBeUndefined()
        expect(failures).toHaveLength(1)
        expect(failures[0]?.path).toBe(path.join(directory, "agents", "computed.md"))
        expect(agents.valid?.description).toBe("Valid agents: colon repair")
        expect(commands.valid?.description).toBe("Valid commands: colon repair")
        expect((yield* skills.get("valid"))?.description).toBe("Valid skills: colon repair")
      }),
    { git: true },
  )
}
