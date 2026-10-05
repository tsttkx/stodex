import { expect, spyOn } from "bun:test"
import { Effect } from "effect"
import path from "node:path"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { CrossSpawnSpawner } from "@opencode-ai/core/cross-spawn-spawner"
import { FSUtil } from "@opencode-ai/core/fs-util"
import { Git } from "../../src/git"
import { Vcs } from "../../src/project/vcs"
import { EventV2Bridge } from "../../src/event-v2-bridge"
import { TestInstance } from "../fixture/fixture"
import { testEffect } from "../lib/effect"

const it = testEffect(
  LayerNode.compile(LayerNode.group([Vcs.node, Git.node, EventV2Bridge.node, FSUtil.node, CrossSpawnSpawner.node])),
)

for (const mode of ["git", "branch"] as const) {
  for (const action of ["added", "modified", "deleted"] as const) {
    it.instance(
      `${mode} ${action} binary paths containing a Git header separator retain independent batched patches`,
      () =>
        Effect.gen(function* () {
          const instance = yield* TestInstance
          const git = yield* Git.Service
          const vcs = yield* Vcs.Service
          const fs = yield* FSUtil.Service
          const names = ["space b/name.bin", "name.bin b/space b/name.bin", "ordinary.bin"]
          expect((yield* git.run(["branch", "-M", "main"], { cwd: instance.directory })).exitCode).toBe(0)
          if (action !== "added") {
            yield* Effect.forEach(names, (name, index) =>
              fs.writeWithDirs(path.join(instance.directory, name), `\0before ${index}\n`),
            )
            expect((yield* git.run(["add", "."], { cwd: instance.directory })).exitCode).toBe(0)
            expect(
              (yield* git.run(["commit", "--no-gpg-sign", "-m", "binary fixtures"], { cwd: instance.directory }))
                .exitCode,
            ).toBe(0)
          }
          if (mode === "branch")
            expect((yield* git.run(["checkout", "-b", "feature"], { cwd: instance.directory })).exitCode).toBe(0)
          yield* Effect.forEach(names, (name, index) =>
            action === "deleted"
              ? fs.remove(path.join(instance.directory, name))
              : fs.writeWithDirs(path.join(instance.directory, name), `\0after ${index}\n`),
          )
          if (action === "added") expect((yield* git.run(["add", "."], { cwd: instance.directory })).exitCode).toBe(0)
          const fallback = yield* Effect.acquireRelease(
            Effect.sync(() => spyOn(git, "patch")),
            (spy) => Effect.sync(() => spy.mockRestore()),
          )
          const changes = yield* vcs.diff(mode)
          expect(changes).toHaveLength(names.length)
          // Every complete batch already contains these binary changes.
          expect(fallback).not.toHaveBeenCalled()
          for (const name of names) {
            const change = changes.find((entry) => entry.file === name)
            expect(change?.status).toBe(action)
            expect(change?.patch).toBe((yield* git.patch(instance.directory, "HEAD", name)).text)
            expect(change?.patch?.match(/^diff --git /gm)).toHaveLength(1)
          }
        }),
      { git: true },
    )
  }
}
