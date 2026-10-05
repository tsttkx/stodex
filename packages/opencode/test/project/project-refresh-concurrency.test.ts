import { expect } from "bun:test"
import path from "node:path"
import { Deferred, Effect, Fiber, Layer } from "effect"
import { ChildProcess, ChildProcessSpawner } from "effect/unstable/process"
import { AppNodeBuilder } from "@opencode-ai/core/effect/app-node-builder"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { CrossSpawnSpawner } from "@opencode-ai/core/cross-spawn-spawner"
import { FSUtil } from "@opencode-ai/core/fs-util"
import { Project } from "@/project/project"
import { tmpdirScoped } from "../fixture/fixture"
import { testEffect } from "../lib/effect"

const it = testEffect(AppNodeBuilder.build(LayerNode.group([FSUtil.node, CrossSpawnSpawner.node])))

for (const operation of ["add", "remove", "settings", "worktree"] as const) {
  it.live(`directory refresh preserves a concurrent project ${operation}`, () =>
    Effect.gen(function* () {
      const fs = yield* FSUtil.Service
      const directory = yield* tmpdirScoped({ git: true })
      const existing = path.join(directory, "existing")
      const added = path.join(directory, "added")
      const missing = path.join(directory, "missing")
      yield* fs.makeDirectory(existing)
      if (operation !== "worktree") yield* fs.makeDirectory(added)
      if (operation === "worktree") {
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
        const child = yield* spawner.spawn(
          ChildProcess.make("git", ["worktree", "add", "--detach", added, "HEAD"], {
            cwd: directory,
            extendEnv: true,
            stdin: "ignore",
            stdout: "ignore",
            stderr: "ignore",
          }),
        )
        expect(yield* child.exitCode).toBe(ChildProcessSpawner.ExitCode(0))
      }
      const observed = yield* Deferred.make<void>()
      const resume = yield* Deferred.make<void>()
      const state = { armed: false }
      yield* Effect.addFinalizer(() => Deferred.succeed(resume, undefined))
      yield* Effect.gen(function* () {
        const project = yield* Project.Service
        const initial = yield* project.fromDirectory(directory)
        yield* project.addSandbox(initial.project.id, existing)
        yield* project.addSandbox(initial.project.id, missing)
        if (operation === "settings") {
          yield* project.update({
            projectID: initial.project.id,
            name: "old name",
            icon: { override: "old icon", color: "red" },
            commands: { start: "echo old" },
          })
          yield* project.setInitialized(initial.project.id)
        }
        state.armed = true
        const refresh = yield* project.fromDirectory(directory).pipe(Effect.forkScoped)
        yield* Deferred.await(observed)
        if (operation === "add") yield* project.addSandbox(initial.project.id, added)
        if (operation === "remove") yield* project.removeSandbox(initial.project.id, existing)
        if (operation === "worktree") yield* project.fromDirectory(added)
        if (operation === "settings") {
          yield* project.update({
            projectID: initial.project.id,
            name: "new name",
            icon: { override: "new icon", color: "blue" },
            commands: { start: "echo ready" },
          })
          yield* project.setInitialized(initial.project.id)
        }
        const changed = yield* project.get(initial.project.id)
        yield* Deferred.succeed(resume, undefined)
        const refreshed = yield* Fiber.join(refresh)
        const stored = yield* project.get(initial.project.id)
        const expected =
          operation === "remove" ? [] : operation === "add" || operation === "worktree" ? [existing, added] : [existing]
        expect(stored?.sandboxes).toEqual(expected)
        expect(refreshed.project.sandboxes).toEqual(expected)
        if (operation === "settings") {
          expect(stored?.name).toBe(changed?.name)
          expect(stored?.icon).toEqual(changed?.icon)
          expect(stored?.commands).toEqual(changed?.commands)
          expect(stored?.time.initialized).toBe(changed?.time.initialized)
          expect(stored).toEqual(refreshed.project)
        }
      }).pipe(
        Effect.provide(
          AppNodeBuilder.build(LayerNode.group([Project.node, CrossSpawnSpawner.node]), [
            [
              FSUtil.node,
              Layer.succeed(
                FSUtil.Service,
                FSUtil.Service.of({
                  ...fs,
                  // Delay the actual completed existence check at the stale-snapshot boundary.
                  exists: (target) =>
                    fs.exists(target).pipe(
                      Effect.tap(() => {
                        if (!state.armed || target !== existing) return Effect.void
                        state.armed = false
                        return Deferred.succeed(observed, undefined).pipe(Effect.andThen(Deferred.await(resume)))
                      }),
                    ),
                }),
              ),
            ],
          ]),
        ),
      )
    }),
  )
}
