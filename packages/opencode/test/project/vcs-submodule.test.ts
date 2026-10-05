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
import { TestInstance, tmpdirScoped } from "../fixture/fixture"
import { testEffect } from "../lib/effect"

const it = testEffect(
  LayerNode.compile(LayerNode.group([Vcs.node, Git.node, EventV2Bridge.node, FSUtil.node, CrossSpawnSpawner.node])),
)
for (const format of ["log", "diff"]) {
  for (const mode of ["git", "branch"] as const) {
    for (const change of ["advanced", "dirty", "added", "deleted"] as const) {
      it.instance(
        `${format} ${mode} ${change}: submodule and neighboring patches preserve their identities`,
        () =>
          Effect.gen(function* () {
            const instance = yield* TestInstance
            const git = yield* Git.Service
            const vcs = yield* Vcs.Service
            const fs = yield* FSUtil.Service
            const source = yield* tmpdirScoped({ git: true })
            yield* fs.writeFileString(path.join(source, "inside.txt"), "original nested content\n")
            yield* fs.writeWithDirs(path.join(source, "nested/second.txt"), "another nested file\n")
            expect((yield* git.run(["add", "."], { cwd: source })).exitCode).toBe(0)
            expect((yield* git.run(["commit", "--no-gpg-sign", "-m", "nested files"], { cwd: source })).exitCode).toBe(
              0,
            )
            expect((yield* git.run(["branch", "-M", "main"], { cwd: instance.directory })).exitCode).toBe(0)
            yield* fs.writeFileString(path.join(instance.directory, "ordinary.txt"), "parent before\n")
            if (change !== "added")
              expect(
                (yield* git.run(["-c", "protocol.file.allow=always", "submodule", "add", "--", source, "module"], {
                  cwd: instance.directory,
                })).exitCode,
              ).toBe(0)
            expect((yield* git.run(["add", "."], { cwd: instance.directory })).exitCode).toBe(0)
            expect(
              (yield* git.run(["commit", "--no-gpg-sign", "-m", "parent fixture"], { cwd: instance.directory }))
                .exitCode,
            ).toBe(0)
            if (mode === "branch")
              expect((yield* git.run(["checkout", "-b", "feature"], { cwd: instance.directory })).exitCode).toBe(0)
            if (change === "added")
              expect(
                (yield* git.run(["-c", "protocol.file.allow=always", "submodule", "add", "--", source, "module"], {
                  cwd: instance.directory,
                })).exitCode,
              ).toBe(0)
            if (change === "deleted")
              expect((yield* git.run(["rm", "-f", "--", "module"], { cwd: instance.directory })).exitCode).toBe(0)
            if (change === "advanced" || change === "dirty") {
              yield* fs.writeFileString(path.join(instance.directory, "module/inside.txt"), "changed nested content\n")
              yield* fs.writeFileString(
                path.join(instance.directory, "module/nested/second.txt"),
                "second changed nested content\n",
              )
              if (change === "advanced") {
                expect((yield* git.run(["add", "."], { cwd: path.join(instance.directory, "module") })).exitCode).toBe(
                  0,
                )
                expect(
                  (yield* git.run(
                    [
                      "-c",
                      "user.name=Fixture",
                      "-c",
                      "user.email=fixture@example.invalid",
                      "commit",
                      "--no-gpg-sign",
                      "-m",
                      "nested update",
                    ],
                    { cwd: path.join(instance.directory, "module") },
                  )).exitCode,
                ).toBe(0)
              }
            }
            yield* fs.writeFileString(path.join(instance.directory, "ordinary.txt"), "parent after\n")
            yield* fs.writeFileString(path.join(instance.directory, "untracked.txt"), "parent untracked\n")
            expect((yield* git.run(["config", "diff.submodule", format], { cwd: instance.directory })).exitCode).toBe(0)
            const fallback = yield* Effect.acquireRelease(
              Effect.sync(() => spyOn(git, "patch")),
              (spy) => Effect.sync(() => spy.mockRestore()),
            )
            const changes = yield* vcs.diff(mode)
            expect(changes.find((item) => item.file === "module")?.status).toBe(
              change === "added" || change === "deleted" ? change : "modified",
            )
            expect(fallback).not.toHaveBeenCalled()
            for (const file of ["module", "ordinary.txt"]) {
              const oracle = yield* git.run(
                ["diff", "--submodule=short", "--no-color", "--unified=2147483647", "HEAD", "--", file],
                { cwd: instance.directory },
              )
              expect(oracle.exitCode).toBe(0)
              expect(changes.find((item) => item.file === file)?.patch).toBe(oracle.text())
              expect((yield* git.patch(instance.directory, "HEAD", file, { context: 2147483647 })).text).toBe(
                oracle.text(),
              )
            }
            const batch = yield* git.patchAll(instance.directory, "HEAD")
            const expectedBatch = yield* git.run(["diff", "--submodule=short", "--no-color", "HEAD"], {
              cwd: instance.directory,
            })
            expect(expectedBatch.exitCode).toBe(0)
            expect(batch.text).toBe(expectedBatch.text())
            const raw = parsePatch(yield* vcs.diffRaw())
            expect(
              raw.filter((item) => item.oldFileName === "a/module" || item.newFileName === "b/module"),
            ).toHaveLength(1)
            expect(raw.some((item) => item.newFileName === "b/module/inside.txt")).toBe(false)
            expect(raw.some((item) => item.newFileName === "b/untracked.txt")).toBe(true)
            expect(changes.find((item) => item.file === "untracked.txt")?.patch).toContain("+parent untracked")
            expect(
              (yield* git.run(["config", "--get", "diff.submodule"], { cwd: instance.directory })).text().trim(),
            ).toBe(format)
          }),
        { git: true },
        45_000,
      )
    }
  }
}
