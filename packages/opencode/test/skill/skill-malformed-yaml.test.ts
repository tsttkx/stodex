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
  { label: "unterminated collection", metadata: "description: [broken", eol: "\n", prefix: "" },
  { label: "unterminated quote", metadata: 'description: "broken', eol: "\n", prefix: "" },
  { label: "duplicate key", metadata: "description: first\ndescription: second", eol: "\n", prefix: "" },
  {
    label: "partially repairable metadata",
    metadata: "description: Broken: metadata\nhooks: [broken",
    eol: "\n",
    prefix: "",
  },
  { label: "BOM and CRLF", metadata: "description: [broken", eol: "\r\n", prefix: "\uFEFF" },
  { label: "YAML header", metadata: "description: [broken", eol: "\n", prefix: "", opening: "---yaml \t" },
  { label: "yml alias", metadata: "description: [broken", eol: "\n", prefix: "", opening: "---yml" },
  { label: "uppercase YAML", metadata: "description: [broken", eol: "\n", prefix: "", opening: "---YAML" },
  { label: "mixed-case alias", metadata: "description: [broken", eol: "\n", prefix: "", opening: "---YmL" },
]) {
  it.instance(
    `legacy malformed skill YAML retains its slash command: ${entry.label}`,
    () =>
      Effect.gen(function* () {
        const active = yield* TestInstance
        const skills = yield* Skill.Service
        const commands = yield* Command.Service
        const file = path.join(active.directory, ".stodex", "skills", "recovered", "SKILL.md")
        const body = ["", "  Recover the requested task.  ", "", "---", "Keep this body separator.", ""].join(entry.eol)
        yield* Effect.promise(() =>
          Bun.write(
            file,
            entry.prefix +
              [
                entry.opening ?? "---",
                "name: discarded-name",
                "disable-model-invocation: true",
                "user-invocable: false",
                entry.metadata.replaceAll("\n", entry.eol),
                "---",
                body,
              ].join(entry.eol),
          ),
        )
        const selected = yield* skills.get("recovered")
        expect(selected?.name).toBe("recovered")
        expect(selected?.description).toBe("Recover the requested task.")
        expect(selected?.content).toBe(body)
        expect(selected?.location).toBe(file)
        expect(selected?.disableModelInvocation).toBeUndefined()
        expect(selected?.userInvocable).toBeUndefined()
        expect((yield* commands.get("recovered"))?.source).toBe("skill")
        expect((yield* commands.get("recovered"))?.template).toContain(body)
        expect((yield* skills.available()).some((skill) => skill.name === "recovered")).toBe(true)
        expect(yield* skills.get("discarded-name")).toBeUndefined()
      }),
    { git: true },
  )
}

it.instance(
  "legacy skill recovery preserves valid metadata and rejects invalid field types",
  () =>
    Effect.gen(function* () {
      const active = yield* TestInstance
      const skills = yield* Skill.Service
      const commands = yield* Command.Service
      yield* Effect.promise(() =>
        Bun.write(
          path.join(active.directory, ".stodex", "skills", "valid", "SKILL.md"),
          "---\nname: manual\ndescription: Review code: carefully\ndisable-model-invocation: YES\nuser-invocable: ON\n---\nValid body",
        ),
      )
      yield* Effect.promise(() =>
        Bun.write(
          path.join(active.directory, ".stodex", "skills", "invalid", "SKILL.md"),
          "---\nname: [invalid]\n---\nInvalid type body",
        ),
      )
      expect(yield* skills.get("manual")).toMatchObject({
        name: "manual",
        description: "Review code: carefully",
        content: "Valid body",
        disableModelInvocation: true,
        userInvocable: true,
        mode: "user-only",
      })
      expect(yield* skills.get("invalid")).toBeUndefined()
      expect((yield* commands.get("manual"))?.source).toBe("skill")
      expect((yield* skills.available()).some((skill) => skill.name === "manual")).toBe(false)
    }),
  { git: true },
)
