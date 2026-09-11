import path from "node:path"
import { expect } from "bun:test"
import { Effect, Layer } from "effect"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { CrossSpawnSpawner } from "@opencode-ai/core/cross-spawn-spawner"
import { Command } from "../../src/command"
import { saveWorkflow } from "../../src/dynamic-workflow/save"
import { createCoordinatorExecution, publishTaskGraph } from "../../src/tool/coordinator-state"
import { TestInstance, testInstanceStoreLayer, tmpdirScoped, provideInstance } from "../fixture/fixture"
import { testEffect } from "../lib/effect"

const it = testEffect(
  Layer.mergeAll(LayerNode.compile(Command.node), LayerNode.compile(CrossSpawnSpawner.node), testInstanceStoreLayer),
)

it.instance(
  "Project Static commands take precedence over User Dynamic commands",
  () =>
    Effect.gen(function* () {
      const active = yield* TestInstance
      const commands = yield* Command.Service
      const name = `priority-${crypto.randomUUID()}`
      const saved = yield* Effect.promise(async () => {
        await Bun.write(path.join(active.directory, ".stodex/workflow-runs/wfr_save/script.js"), 'return "personal"')
        await saveWorkflow(active.directory, { runId: "wfr_save", name, kind: "dynamic", scope: "personal" })
        const execution = createCoordinatorExecution({
          project_directory: active.directory,
          session_id: "priority-save",
          mode: "ensure",
        })
        publishTaskGraph(
          execution,
          { version: 1, tasks: [{ id: "inspect", type: "lesson", title: "Inspect", outputs: [] }] },
          0,
        )
        return saveWorkflow(active.directory, { runId: execution.id, name, kind: "static", scope: "project" })
      })
      yield* commands.refresh("personal")
      const command = yield* commands.get(name)
      expect(command?.description).toContain("Static")
      expect(yield* Effect.promise(async () => command?.template)).toContain(JSON.stringify(saved.path))
      expect(yield* commands.workflowNameConflict(name)).toBeUndefined()
      expect(yield* commands.workflowNameConflict("review")).toContain("Command /review already exists")
    }),
  30000,
)

it.live(
  "refreshes personal Workflow commands across open project caches",
  () =>
    Effect.gen(function* () {
      const first = yield* tmpdirScoped({ git: true })
      const second = yield* tmpdirScoped({ git: true })
      const commands = yield* Command.Service
      yield* commands.list().pipe(provideInstance(first))
      yield* commands.list().pipe(provideInstance(second))
      const name = `personal-${crypto.randomUUID()}`
      yield* Effect.promise(async () => {
        await Bun.write(path.join(first, ".stodex/workflow-runs/wfr_personal/script.js"), 'return "saved"')
        await saveWorkflow(first, { kind: "dynamic", scope: "personal", name, runId: "wfr_personal" })
      })
      // The second project's previously loaded list remains stale until user-scope invalidation.
      expect(yield* commands.get(name).pipe(provideInstance(second))).toBeUndefined()
      yield* commands.refresh("personal").pipe(provideInstance(first))
      expect((yield* commands.get(name).pipe(provideInstance(first)))?.source).toBe("workflow")
      expect((yield* commands.get(name).pipe(provideInstance(second)))?.source).toBe("workflow")
    }),
  30000,
)

it.instance(
  "registers saved Static graphs and Dynamic scripts as reusable commands",
  () =>
    Effect.gen(function* () {
      const active = yield* TestInstance
      const commands = yield* Command.Service
      // The daemon may have loaded commands before the user saved either workflow.
      yield* commands.list()
      const saved = yield* Effect.promise(async () => {
        await Bun.write(path.join(active.directory, ".stodex/workflow-runs/wfr_save/script.js"), 'return "saved"')
        await saveWorkflow(active.directory, {
          kind: "dynamic",
          scope: "project",
          name: "saved-dynamic",
          runId: "wfr_save",
        })
        const execution = createCoordinatorExecution({
          project_directory: active.directory,
          session_id: "save-command-host",
          mode: "ensure",
        })
        publishTaskGraph(
          execution,
          {
            version: 1,
            tasks: [{ id: "inspect", type: "lesson", title: "Inspect", prompt: "Inspect the source", outputs: [] }],
          },
          0,
        )
        return saveWorkflow(active.directory, {
          kind: "static",
          scope: "project",
          name: "saved-static",
          runId: execution.id,
        })
      })
      yield* commands.refresh("project")
      const dynamic = yield* commands.get("saved-dynamic")
      const fixed = yield* commands.get("saved-static")
      expect(dynamic?.source).toBe("workflow")
      expect(fixed?.source).toBe("workflow")
      expect(yield* Effect.promise(async () => dynamic?.template)).toContain('name="saved-dynamic"')
      const template = yield* Effect.promise(async () => fixed?.template)
      expect(template).toContain(JSON.stringify(saved.path))
      expect(template).toContain("fresh coordinator execution")
      expect(template).toContain("Preserve role isolation, verification gates and permissions")
      expect(template).toContain("$ARGUMENTS")
    }),
  30000,
)
