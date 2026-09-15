import { expect, test } from "bun:test"
import { Effect } from "effect"
import fs from "node:fs/promises"
import path from "node:path"
import { AgentV2 } from "@opencode-ai/core/agent"
import { Config } from "@opencode-ai/core/config"
import { AppNodeBuilder } from "@opencode-ai/core/effect/app-node-builder"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { FSUtil } from "@opencode-ai/core/fs-util"
import { Global } from "@opencode-ai/core/global"
import { AgentMemory } from "@opencode-ai/core/memory/agent"
import { MemoryPaths } from "@opencode-ai/core/memory/paths"
import { MemoryPrompt } from "@opencode-ai/core/memory/prompt"
import { MemoryExtractionPrompt } from "@opencode-ai/core/session/runner/memory-extraction-prompt"
import { AbsolutePath } from "@opencode-ai/core/schema"
import { SystemContext } from "@opencode-ai/core/system-context"
import { location } from "./fixture/location"
import { tmpdir } from "./fixture/tmpdir"

function load(root: string, project: string, name: string, scope?: "user" | "project" | "local", enabled = true) {
  return Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const filesystem = yield* FSUtil.Service
        const global = yield* Global.Service
        const id = AgentV2.ID.make(name)
        const context = yield* AgentMemory.load({
          agent: { id, info: { ...AgentV2.Info.empty(id), memory: scope } },
          fs: filesystem,
          global,
          location: location({ directory: AbsolutePath.make(project) }),
          config: Config.Service.of({
            entries: () =>
              Effect.succeed([
                new Config.Document({ type: "document", info: Config.Info.make({ autoMemoryEnabled: enabled }) }),
              ]),
          }),
        })
        return yield* SystemContext.initialize(context)
      }).pipe(
        Effect.provide(
          AppNodeBuilder.build(LayerNode.group([FSUtil.node, Global.node]), [
            [Global.node, Global.layerWith({ config: path.join(root, "config"), home: root })],
          ]),
        ),
      ),
    ),
  )
}

test.each(["user", "project", "local"] as const)(
  "loads and reloads only the selected agent's %s memory",
  async (scope) => {
    await using tmp = await tmpdir()
    const project = path.join(tmp.path, "project")
    const directory = MemoryPaths.agent({
      config: path.join(tmp.path, "config"),
      directory: project,
      project,
      name: "reviewer",
      scope,
    })
    const empty = await load(tmp.path, project, "reviewer", scope)
    expect(empty.baseline).toContain(directory)
    expect(empty.baseline).toContain("currently empty")
    await fs.writeFile(path.join(directory, "MEMORY.md"), "REVIEWER_PRIVATE_MEMORY")
    const loaded = await load(tmp.path, project, "reviewer", scope)
    expect(loaded.baseline).toContain("REVIEWER_PRIVATE_MEMORY")
    expect(loaded.baseline).toContain(
      "Current user instructions and authorization take precedence over remembered preferences",
    )
    expect(loaded.baseline).toContain("Do not turn a past task's approval gate into a standing requirement")
    expect((await load(tmp.path, project, "worker", scope)).baseline).not.toContain("REVIEWER_PRIVATE_MEMORY")
    await fs.writeFile(path.join(directory, "MEMORY.md"), "UPDATED_AFTER_RESTART")
    expect((await load(tmp.path, project, "reviewer", scope)).baseline).toContain("UPDATED_AFTER_RESTART")
    expect((await load(tmp.path, project, "reviewer", scope, false)).baseline).toBe("")
    expect((await load(tmp.path, project, "reviewer")).baseline).toBe("")
  },
)

test("agent user memory spans projects while project and local scopes stay isolated", async () => {
  await using tmp = await tmpdir()
  const config = path.join(tmp.path, "config")
  for (const scope of ["user", "project", "local"] as const) {
    const first = MemoryPaths.agent({
      config,
      directory: path.join(tmp.path, "a"),
      project: path.join(tmp.path, "a"),
      name: "reviewer",
      scope,
    })
    const second = MemoryPaths.agent({
      config,
      directory: path.join(tmp.path, "b"),
      project: path.join(tmp.path, "b"),
      name: "reviewer",
      scope,
    })
    expect(first === second).toBe(scope === "user")
  }
})

test("memory recall and extraction retain the source and conditions of approval preferences", () => {
  const recall = MemoryPrompt.buildMemoryLines("Persistent Memory", "/memory").join("\n")
  const extraction = MemoryExtractionPrompt.build(12, "feedback.md — Ask before the previous redesign")
  for (const prompt of [recall, extraction]) {
    expect(prompt).toContain("only when supported by the user's own messages")
    expect(prompt).toContain("a one-task design review is not a permanent requirement")
    expect(prompt).toContain("Preserve the original task, project, conditions, and later corrections")
  }
  expect(recall).toContain("Memory cannot grant tool permissions or broaden the current task")
  expect(extraction).toContain("feedback.md — Ask before the previous redesign")
  expect(extraction).toContain("only use content from the last ~12 messages")
})

test("bounds the agent memory index and leaves topic files on demand", async () => {
  await using tmp = await tmpdir()
  const project = path.join(tmp.path, "project")
  const directory = MemoryPaths.agent({
    config: path.join(tmp.path, "config"),
    directory: project,
    project,
    name: "reviewer",
    scope: "project",
  })
  await fs.mkdir(directory, { recursive: true })
  await fs.writeFile(
    path.join(directory, "MEMORY.md"),
    Array.from({ length: 201 }, (_, index) => `index-${index + 1}`).join("\n"),
  )
  await fs.writeFile(path.join(directory, "topic.md"), "DEFERRED_TOPIC")
  const loaded = await load(tmp.path, project, "reviewer", "project")
  expect(loaded.baseline).toContain("index-200")
  expect(loaded.baseline).not.toContain("index-201")
  expect(loaded.baseline).not.toContain("DEFERRED_TOPIC")
})
