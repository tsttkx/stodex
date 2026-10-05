import { expect, spyOn } from "bun:test"
import path from "node:path"
import { Effect, Fiber, Layer } from "effect"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { CrossSpawnSpawner } from "@opencode-ai/core/cross-spawn-spawner"
import { RuntimeFlags } from "../../src/effect/runtime-flags"
import { Skill } from "../../src/skill"
import { Filesystem } from "../../src/util/filesystem"
import { provideInstance, testInstanceStoreLayer, tmpdirScoped } from "../fixture/fixture"
import { awaitWithTimeout, testEffect } from "../lib/effect"

const it = testEffect(
  Layer.mergeAll(
    LayerNode.compile(Skill.node, [[RuntimeFlags.node, RuntimeFlags.layer({ disableExternalSkills: true })]]),
    LayerNode.compile(CrossSpawnSpawner.node),
    testInstanceStoreLayer,
  ),
)

for (const delayed of ["first", "second"] as const) {
  it.live(`configured skill path order is independent of a slower ${delayed} read`, () =>
    Effect.gen(function* () {
      const directory = yield* tmpdirScoped({ git: true, config: { skills: { paths: ["first", "second"] } } })
      const files = ["first", "second"].map((name) => path.join(directory, name, "SKILL.md"))
      yield* Effect.promise(() =>
        Promise.all(
          files.map((file, index) =>
            Bun.write(file, `---\nname: same-name\ndescription: Source ${index}\n---\n\nsource-${index}\n`),
          ),
        ),
      )
      const ready = { first: Promise.withResolvers<void>(), second: Promise.withResolvers<void>() }
      const resume = Promise.withResolvers<void>()
      const read = Filesystem.readText
      const intercept = spyOn(Filesystem, "readText").mockImplementation(async (file) => {
        const result = await read(file)
        const name = file === files[0] ? "first" : file === files[1] ? "second" : undefined
        if (!name) return result
        ready[name].resolve()
        if (name === delayed) await resume.promise
        return result
      })
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          resume.resolve()
          intercept.mockRestore()
        }),
      )
      yield* provideInstance(directory)(
        Effect.gen(function* () {
          const skills = yield* Skill.Service
          const loaded = yield* skills.get("same-name").pipe(Effect.forkScoped)
          yield* awaitWithTimeout(
            Effect.promise(() => Promise.all([ready.first.promise, ready.second.promise])),
            "both skill file reads never started",
          )
          // Let the completed read reach the real parser and loader before releasing its sibling.
          yield* Effect.promise(() => new Promise<void>((resolve) => setImmediate(resolve)))
          resume.resolve()
          const selected = yield* Fiber.join(loaded)
          expect(selected?.location).toBe(files[1])
          expect(selected?.description).toBe("Source 1")
          expect(selected?.content.trim()).toBe("source-1")
        }),
      )
    }),
  )
}

it.live("invalid later skill metadata does not erase an earlier valid definition", () =>
  Effect.gen(function* () {
    const directory = yield* tmpdirScoped({ git: true, config: { skills: { paths: ["first", "second"] } } })
    const first = path.join(directory, "first", "SKILL.md")
    yield* Effect.promise(() =>
      Bun.write(first, "---\nname: same-name\ndescription: Valid definition\n---\n\nvalid content\n"),
    )
    yield* Effect.promise(() =>
      Bun.write(
        path.join(directory, "second", "SKILL.md"),
        "---\nname: same-name\ndescription: 123\n---\n\ninvalid content\n",
      ),
    )
    yield* provideInstance(directory)(
      Effect.gen(function* () {
        const skills = yield* Skill.Service
        const selected = yield* skills.get("same-name")
        expect(selected?.location).toBe(first)
        expect(selected?.content.trim()).toBe("valid content")
      }),
    )
  }),
)

it.live("a disk definition still overrides the built-in skill", () =>
  Effect.gen(function* () {
    const directory = yield* tmpdirScoped({ git: true })
    const file = path.join(directory, ".stodex", "skills", "customize-stodex", "SKILL.md")
    yield* Effect.promise(() =>
      Bun.write(file, "---\nname: customize-stodex\ndescription: Project customization\n---\n\nproject definition\n"),
    )
    yield* provideInstance(directory)(
      Effect.gen(function* () {
        const skills = yield* Skill.Service
        const selected = yield* skills.get("customize-stodex")
        expect(selected?.location).toBe(file)
        expect(selected?.content.trim()).toBe("project definition")
      }),
    )
  }),
)
