import path from "node:path"
import { Effect, Schema } from "effect"
import { AppNodeBuilder } from "@opencode-ai/core/effect/app-node-builder"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { CrossSpawnSpawner } from "@opencode-ai/core/cross-spawn-spawner"
import { Project } from "../../src/project/project"

const [mode, directory, operation, worker] = process.argv.slice(2)
const count = 200

await Effect.runPromise(
  Effect.gen(function* () {
    const project = yield* Project.Service
    if (mode === "seed") {
      const resolved = yield* project.fromDirectory(directory)
      if (operation !== "add") {
        yield* Effect.forEach(
          Array.from({ length: operation === "remove" ? count * 2 : count }, (_, index) => index),
          (index) => project.addSandbox(resolved.project.id, path.join(directory, `existing-${index}`)),
        )
      }
      yield* Effect.promise(() => Bun.write(path.join(directory, "project.json"), JSON.stringify(resolved.project)))
      return
    }
    const initial = Schema.decodeUnknownSync(Project.Info)(
      yield* Effect.promise(() => Bun.file(path.join(directory, "project.json")).json()),
    )
    if (mode === "inspect") {
      const result = yield* project.get(initial.id)
      yield* Effect.promise(() => Bun.write(path.join(directory, "result.json"), JSON.stringify(result)))
      return
    }
    yield* Effect.promise(async () => {
      await Bun.write(path.join(directory, `ready-${worker}`), "ready")
      const deadline = Date.now() + 60_000
      while (!(await Bun.file(path.join(directory, "go")).exists())) {
        if (Date.now() >= deadline) throw new Error("Sandbox worker start gate did not open")
        await Bun.sleep(10)
      }
    })
    yield* Effect.forEach(
      Array.from({ length: count }, (_, index) => index),
      (index) => {
        if (operation === "add" || (operation === "mixed" && worker === "a"))
          return project.addSandbox(initial.id, path.join(directory, `added-${worker}-${index}`))
        return project.removeSandbox(
          initial.id,
          path.join(directory, `existing-${index + (operation === "remove" && worker === "b" ? count : 0)}`),
        )
      },
    )
  }).pipe(Effect.provide(AppNodeBuilder.build(LayerNode.group([Project.node, CrossSpawnSpawner.node]))), Effect.scoped),
)
