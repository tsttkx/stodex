import { expect, spyOn } from "bun:test"
import { Effect } from "effect"
import path from "node:path"
import { parsePatch } from "diff"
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

for (const config of ["color.ui", "color.diff"]) {
  for (const mode of ["git", "branch"] as const) {
    it.instance(
      `${config}=always: ${mode} produces parseable patches without per-file fallbacks`,
      () =>
        Effect.gen(function* () {
          const instance = yield* TestInstance
          const git = yield* Git.Service
          const vcs = yield* Vcs.Service
          const fs = yield* FSUtil.Service
          expect((yield* git.run(["config", config, "always"], { cwd: instance.directory })).exitCode).toBe(0)
          expect((yield* git.run(["branch", "-M", "main"], { cwd: instance.directory })).exitCode).toBe(0)
          const names = ["first.txt", "nested/second.txt"]
          yield* Effect.forEach(names, (name, index) =>
            fs.writeWithDirs(path.join(instance.directory, name), `before ${index}\n`),
          )
          expect((yield* git.run(["add", "."], { cwd: instance.directory })).exitCode).toBe(0)
          expect(
            (yield* git.run(["commit", "--no-gpg-sign", "-m", "color fixtures"], { cwd: instance.directory })).exitCode,
          ).toBe(0)
          if (mode === "branch")
            expect((yield* git.run(["checkout", "-b", "feature"], { cwd: instance.directory })).exitCode).toBe(0)
          yield* Effect.forEach(names, (name, index) =>
            fs.writeFileString(path.join(instance.directory, name), `after ${index}\n`),
          )
          yield* fs.writeWithDirs(path.join(instance.directory, "new.txt"), "new file\n")
          const fallback = yield* Effect.acquireRelease(
            Effect.sync(() => spyOn(git, "patch")),
            (spy) => Effect.sync(() => spy.mockRestore()),
          )
          const changes = yield* vcs.diff(mode)
          expect(changes).toHaveLength(3)
          for (const change of changes) {
            expect(change.patch).not.toContain("\x1b[")
            expect(parsePatch(change.patch ?? "")).toHaveLength(1)
            expect(parsePatch(change.patch ?? "")[0].hunks).toHaveLength(1)
          }
          expect(fallback).not.toHaveBeenCalled()
          for (const name of names) {
            const expected = yield* git.run(
              ["--literal-pathspecs", "diff", "--no-color", "--unified=2147483647", "HEAD", "--", name],
              { cwd: instance.directory },
            )
            expect(expected.exitCode).toBe(0)
            expect(changes.find((change) => change.file === name)?.patch).toBe(expected.text())
            expect((yield* git.patch(instance.directory, "HEAD", name, { context: 2147483647 })).text).toBe(
              expected.text(),
            )
          }
          const batch = yield* git.patchAll(instance.directory, "HEAD")
          expect(batch.text).not.toContain("\x1b[")
          expect(parsePatch(batch.text)).toHaveLength(2)
          const raw = yield* vcs.diffRaw()
          expect(raw).not.toContain("\x1b[")
          expect(parsePatch(raw)).toHaveLength(3)
          expect((yield* git.run(["config", "--get", config], { cwd: instance.directory })).text().trim()).toBe(
            "always",
          )
        }),
      { git: true },
      30_000,
    )
  }
}
