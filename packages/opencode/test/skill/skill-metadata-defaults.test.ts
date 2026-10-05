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

for (const entry of [
  {
    label: "description only",
    text: "---\ndescription: Explicit description\n---\nBody",
    name: "directory-name",
    description: "Explicit description",
  },
  {
    label: "no frontmatter",
    text: "# Read configuration\n\nBody",
    name: "directory-name",
    description: "# Read configuration",
  },
  {
    label: "name only",
    text: "---\nname: explicit-name\n---\n\nRead configuration\nBody",
    name: "explicit-name",
    description: "Read configuration",
  },
  {
    label: "blank CRLF lines",
    text: "---\r\nname: explicit-name\r\n---\r\n\r\n  \r\n  Inspect <Config> & settings.  \r\nBody",
    name: "explicit-name",
    description: "Inspect <Config> & settings.",
  },
  {
    label: "explicit description",
    text: "---\nname: explicit-name\ndescription: Preferred description\n---\nBody fallback",
    name: "explicit-name",
    description: "Preferred description",
  },
  { label: "empty body", text: "---\nname: explicit-name\n---\n\n  \n", name: "explicit-name", description: undefined },
]) {
  it.instance(
    `legacy skill metadata defaults: ${entry.label}`,
    () =>
      Effect.gen(function* () {
        const active = yield* TestInstance
        const skills = yield* Skill.Service
        const commands = yield* Command.Service
        const file = path.join(active.directory, ".stodex", "skills", "directory-name", "SKILL.md")
        yield* Effect.promise(() => Bun.write(file, entry.text))
        const selected = yield* skills.get(entry.name)
        expect(selected?.name).toBe(entry.name)
        expect(selected?.description).toBe(entry.description)
        expect(selected?.location).toBe(file)
        expect((yield* commands.get(entry.name))?.source).toBe("skill")
        yield* Effect.promise(() =>
          Bun.write(
            path.join(active.directory, ".stodex", "skill-settings.json"),
            JSON.stringify({ [entry.name]: "name-only" }),
          ),
        )
        const summary = Skill.fmt(
          (yield* skills.all()).filter((skill) => skill.name === entry.name),
          { verbose: true },
        )
        expect(summary).toContain(`<name>${entry.name}</name>`)
        expect(summary).not.toContain("<description>")
      }),
    { git: true },
  )
}
