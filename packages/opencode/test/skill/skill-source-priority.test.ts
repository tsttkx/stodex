import { expect } from "bun:test"
import path from "node:path"
import fs from "node:fs/promises"
import { Effect, Layer } from "effect"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { CrossSpawnSpawner } from "@opencode-ai/core/cross-spawn-spawner"
import { Global } from "@opencode-ai/core/global"
import { Skill } from "../../src/skill"
import { RuntimeFlags } from "../../src/effect/runtime-flags"
import { provideInstance, testInstanceStoreLayer, tmpdirScoped } from "../fixture/fixture"
import { testEffect } from "../lib/effect"

const it = testEffect(
  Layer.mergeAll(
    LayerNode.compile(Skill.node),
    LayerNode.compile(Global.node),
    LayerNode.compile(CrossSpawnSpawner.node),
    testInstanceStoreLayer,
  ),
)

const withoutExternal = testEffect(
  Layer.mergeAll(
    LayerNode.compile(Skill.node, [[RuntimeFlags.node, RuntimeFlags.layer({ disableExternalSkills: true })]]),
    LayerNode.compile(Global.node),
    LayerNode.compile(CrossSpawnSpawner.node),
    testInstanceStoreLayer,
  ),
)

for (const [personal, project] of [
  [".agents", ".agents"],
  [".agents", ".stodex"],
  [".stodex", ".stodex"],
  ["config", ".stodex"],
  ["config", ".agents"],
  [".agents", "additional"],
] as const) {
  it.live(`personal ${personal} skill takes precedence over the same project ${project} skill`, () =>
    Effect.gen(function* () {
      const global = yield* Global.Service
      const directory = yield* tmpdirScoped({ git: true, config: { skills: { paths: ["additional"] } } })
      const name = path.basename(directory)
      const preferred = path.join(
        personal === "config" ? global.config : path.join(global.home, personal),
        "skills",
        name,
        "SKILL.md",
      )
      const fallback = path.join(directory, project, "skills", name, "SKILL.md")
      expect(preferred).toContain(`${path.sep}opencode-test-data-${process.pid}${path.sep}`)
      yield* Effect.addFinalizer(() =>
        Effect.promise(() => fs.rm(path.dirname(preferred), { recursive: true, force: true })),
      )
      yield* Effect.promise(() =>
        Promise.all([
          Bun.write(preferred, `---\nname: ${name}\ndescription: Personal definition\n---\n\npersonal body\n`),
          Bun.write(fallback, `---\nname: ${name}\ndescription: Project definition\n---\n\nproject body\n`),
        ]),
      )
      yield* provideInstance(directory)(
        Effect.gen(function* () {
          const skills = yield* Skill.Service
          const selected = yield* skills.get(name)
          expect(selected?.location).toBe(preferred)
          expect(selected?.description).toBe("Personal definition")
          expect(selected?.content.trim()).toBe("personal body")
          expect((yield* skills.all()).filter((skill) => skill.name === name)).toHaveLength(1)
          expect(yield* skills.dirs()).toContain(path.dirname(fallback))
        }),
      )
    }),
  )
}

it.live("invalid personal metadata preserves the same-name project skill", () =>
  Effect.gen(function* () {
    const global = yield* Global.Service
    const directory = yield* tmpdirScoped({ git: true })
    const name = path.basename(directory)
    const fallback = path.join(directory, ".stodex", "skills", name, "SKILL.md")
    const preferred = path.join(global.config, "skills", name, "SKILL.md")
    expect(preferred).toContain(`${path.sep}opencode-test-data-${process.pid}${path.sep}`)
    yield* Effect.addFinalizer(() =>
      Effect.promise(() => fs.rm(path.dirname(preferred), { recursive: true, force: true })),
    )
    yield* Effect.promise(() =>
      Promise.all([
        Bun.write(preferred, `---\nname: ${name}\ndescription: 123\n---\n\ninvalid personal\n`),
        Bun.write(fallback, `---\nname: ${name}\ndescription: Project fallback\n---\n\nproject body\n`),
      ]),
    )
    yield* provideInstance(directory)(
      Effect.gen(function* () {
        const skills = yield* Skill.Service
        expect((yield* skills.get(name))?.location).toBe(fallback)
      }),
    )
  }),
)

it.live("a personal skill also listed in configured paths keeps its priority and appears once", () =>
  Effect.gen(function* () {
    const global = yield* Global.Service
    const directory = yield* tmpdirScoped({ git: true })
    const name = path.basename(directory)
    const preferred = path.join(global.config, "skills", name, "SKILL.md")
    expect(preferred).toContain(`${path.sep}opencode-test-data-${process.pid}${path.sep}`)
    yield* Effect.addFinalizer(() =>
      Effect.promise(() => fs.rm(path.dirname(preferred), { recursive: true, force: true })),
    )
    yield* Effect.promise(() =>
      Promise.all([
        Bun.write(
          path.join(directory, "stodex.json"),
          JSON.stringify({ skills: { paths: [path.dirname(preferred), "additional"] } }),
        ),
        Bun.write(preferred, `---\nname: ${name}\ndescription: Personal definition\n---\n\npersonal body\n`),
        Bun.write(
          path.join(directory, "additional", "SKILL.md"),
          `---\nname: ${name}\ndescription: Additional definition\n---\n\nadditional body\n`,
        ),
      ]),
    )
    yield* provideInstance(directory)(
      Effect.gen(function* () {
        const skills = yield* Skill.Service
        expect((yield* skills.get(name))?.location).toBe(preferred)
        expect((yield* skills.all()).filter((skill) => skill.name === name)).toHaveLength(1)
        expect((yield* skills.dirs()).filter((dir) => dir === path.dirname(preferred))).toHaveLength(1)
      }),
    )
  }),
)

withoutExternal.live("disabled external discovery excludes personal .agents skills", () =>
  Effect.gen(function* () {
    const global = yield* Global.Service
    const directory = yield* tmpdirScoped({ git: true })
    const name = path.basename(directory)
    const excluded = path.join(global.home, ".agents", "skills", name, "SKILL.md")
    const fallback = path.join(directory, ".stodex", "skills", name, "SKILL.md")
    expect(excluded).toContain(`${path.sep}opencode-test-data-${process.pid}${path.sep}`)
    yield* Effect.addFinalizer(() =>
      Effect.promise(() => fs.rm(path.dirname(excluded), { recursive: true, force: true })),
    )
    yield* Effect.promise(() =>
      Promise.all([
        Bun.write(excluded, `---\nname: ${name}\ndescription: Disabled personal\n---\n\npersonal body\n`),
        Bun.write(fallback, `---\nname: ${name}\ndescription: Project fallback\n---\n\nproject body\n`),
      ]),
    )
    yield* provideInstance(directory)(
      Effect.gen(function* () {
        const skills = yield* Skill.Service
        expect((yield* skills.get(name))?.location).toBe(fallback)
        expect(yield* skills.dirs()).not.toContain(path.dirname(excluded))
      }),
    )
  }),
)
