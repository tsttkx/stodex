import { expect, test } from "bun:test"
import { Effect, Layer } from "effect"
import fs from "node:fs/promises"
import path from "node:path"
import { Config } from "@stodex-ai/core/config"
import { AppNodeBuilder } from "@stodex-ai/core/effect/app-node-builder"
import { LayerNode } from "@stodex-ai/core/effect/layer-node"
import { FSUtil } from "@stodex-ai/core/fs-util"
import { Global } from "@stodex-ai/core/global"
import { InstructionContext } from "@stodex-ai/core/instruction-context"
import { Location } from "@stodex-ai/core/location"
import { AbsolutePath } from "@stodex-ai/core/schema"
import { SystemContext } from "@stodex-ai/core/system-context"
import { SystemContextRegistry } from "@stodex-ai/core/system-context/registry"
import { location } from "./fixture/location"
import { tmpdir } from "./fixture/tmpdir"

async function observe(config: string, directory: string) {
  return Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const filesystem = yield* FSUtil.Service
        const settings = yield* Config.Service
        const global = yield* Global.Service
        const current = yield* Location.Service
        const registry = yield* SystemContextRegistry.Service
        const maintenancePath = yield* InstructionContext.resolveMemoryPath({
          fs: {
            ...filesystem,
            up: () => Effect.die("Memory destination lookup must not discover instructions"),
            readFileStringSafe: () => Effect.die("Memory destination lookup must not read instructions"),
            glob: () => Effect.die("Memory destination lookup must not scan rules"),
          },
          config: settings,
          global,
          location: current,
        })
        const resolved = yield* InstructionContext.resolvePaths({
          fs: filesystem,
          config: settings,
          global,
          location: current,
        })
        const baseline = (yield* SystemContext.initialize(yield* registry.load())).baseline
        expect(maintenancePath).toBe(resolved.resolvedAutoMemoryPath)
        return { resolved, baseline }
      }).pipe(
        Effect.provide(
          AppNodeBuilder.build(
            LayerNode.group([
              SystemContextRegistry.node,
              InstructionContext.node,
              FSUtil.node,
              Config.node,
              Global.node,
              Location.node,
            ]),
            [
              [Global.node, Global.layerWith({ config, home: config })],
              [
                Location.node,
                Layer.succeed(
                  Location.Service,
                  Location.Service.of(location({ directory: AbsolutePath.make(directory) })),
                ),
              ],
            ],
          ),
        ),
      ),
    ),
  )
}

test("continues loading the existing default memory directory", async () => {
  await using tmp = await tmpdir()
  const config = path.join(tmp.path, "config")
  const project = path.join(tmp.path, "project")
  await Promise.all([fs.mkdir(config), fs.mkdir(project)])
  const memory = path.join(config, "projects", project.replace(/[^a-zA-Z0-9]/g, "-"), "memory", "MEMORY.md")
  await fs.mkdir(path.dirname(memory), { recursive: true })
  await fs.writeFile(memory, "REVIEW_PRIVATE_PROJECT_A")
  const runtime = await observe(config, project)
  expect(runtime.resolved.resolvedAutoMemoryPath).toBe(memory)
  expect(runtime.baseline).toContain("REVIEW_PRIVATE_PROJECT_A")
})

test("project memory settings override global settings in the runtime", async () => {
  await using tmp = await tmpdir()
  const config = path.join(tmp.path, "config")
  const project = path.join(tmp.path, "project")
  await Promise.all([fs.mkdir(config), fs.mkdir(project)])
  await fs.writeFile(path.join(config, "stodex.json"), JSON.stringify({ autoMemoryEnabled: false }))
  await fs.writeFile(path.join(project, "stodex.json"), JSON.stringify({ autoMemoryEnabled: true }))
  const runtime = await observe(config, project)
  expect(runtime.resolved.resolvedAutoMemoryPath).toBeDefined()
  await fs.writeFile(path.join(project, "stodex.json"), JSON.stringify({ autoMemoryEnabled: false }))
  expect((await observe(config, project)).resolved.resolvedAutoMemoryPath).toBeUndefined()
})
