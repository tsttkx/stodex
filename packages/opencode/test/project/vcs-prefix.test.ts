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
const configurations = [
  {
    name: "no prefix",
    values: [["diff.noprefix", "true"]],
    paths: ["a/a/name", "a/name", "ordinary"],
    text: "modified",
    binary: "added",
  },
  {
    name: "mnemonic prefix",
    values: [["diff.mnemonicPrefix", "true"]],
    paths: ["name", "w/name", "ordinary"],
    text: "deleted",
    binary: "modified",
  },
  {
    name: "custom prefix",
    values: [
      ["diff.srcPrefix", "before/"],
      ["diff.dstPrefix", "after/"],
    ],
    paths: ["name", "after/name", "ordinary"],
    text: "added",
    binary: "deleted",
  },
] as const

for (const configuration of configurations) {
  for (const mode of ["git", "branch"] as const) {
    for (const format of ["text", "binary"] as const) {
      it.instance(
        `${configuration.name}: ${mode} ${format} changes retain the correct batched patch`,
        () =>
          Effect.gen(function* () {
            const instance = yield* TestInstance
            const git = yield* Git.Service
            const vcs = yield* Vcs.Service
            const fs = yield* FSUtil.Service
            for (const [key, value] of configuration.values)
              expect((yield* git.run(["config", key, value], { cwd: instance.directory })).exitCode).toBe(0)
            expect((yield* git.run(["branch", "-M", "main"], { cwd: instance.directory })).exitCode).toBe(0)
            const names = configuration.paths.map((name) => `${name}.${format === "binary" ? "bin" : "txt"}`)
            const action = configuration[format]
            if (action !== "added") {
              yield* Effect.forEach(names, (name, index) =>
                fs.writeWithDirs(
                  path.join(instance.directory, name),
                  `${format === "binary" ? "\0" : ""}before ${index}\n`,
                ),
              )
              expect((yield* git.run(["add", "."], { cwd: instance.directory })).exitCode).toBe(0)
              expect(
                (yield* git.run(["commit", "--no-gpg-sign", "-m", "prefix fixtures"], { cwd: instance.directory }))
                  .exitCode,
              ).toBe(0)
            }
            if (mode === "branch")
              expect((yield* git.run(["checkout", "-b", "feature"], { cwd: instance.directory })).exitCode).toBe(0)
            yield* Effect.forEach(names, (name, index) =>
              action === "deleted"
                ? fs.remove(path.join(instance.directory, name))
                : fs.writeWithDirs(
                    path.join(instance.directory, name),
                    `${format === "binary" ? "\0" : ""}after ${index}\n`,
                  ),
            )
            if (action === "added") expect((yield* git.run(["add", "."], { cwd: instance.directory })).exitCode).toBe(0)
            const fallback = yield* Effect.acquireRelease(
              Effect.sync(() => spyOn(git, "patch")),
              (spy) => Effect.sync(() => spy.mockRestore()),
            )
            const changes = yield* vcs.diff(mode)
            expect(changes).toHaveLength(names.length)
            expect(fallback).not.toHaveBeenCalled()
            for (const name of names) {
              const change = changes.find((entry) => entry.file === name)
              expect(change?.status).toBe(action)
              expect(change?.patch).toBe((yield* git.patch(instance.directory, "HEAD", name)).text)
              expect(change?.patch).toStartWith(`diff --git a/${name} b/${name}\n`)
            }
            for (const [key, value] of configuration.values)
              expect((yield* git.run(["config", "--get", key], { cwd: instance.directory })).text().trim()).toBe(value)
          }),
        { git: true },
        30_000,
      )
    }
  }
  for (const format of ["text", "binary"] as const) {
    it.instance(
      `${configuration.name}: untracked ${format} patch uses standard prefixes`,
      () =>
        Effect.gen(function* () {
          const instance = yield* TestInstance
          const git = yield* Git.Service
          const vcs = yield* Vcs.Service
          const fs = yield* FSUtil.Service
          for (const [key, value] of configuration.values)
            expect((yield* git.run(["config", key, value], { cwd: instance.directory })).exitCode).toBe(0)
          const name = `nested/new.${format === "binary" ? "bin" : "txt"}`
          yield* fs.writeWithDirs(path.join(instance.directory, name), `${format === "binary" ? "\0" : ""}untracked\n`)
          const changes = yield* vcs.diff("git")
          expect(changes).toHaveLength(1)
          expect(changes[0].file).toBe(name)
          expect(changes[0].status).toBe("added")
          expect(changes[0].patch).toStartWith(`diff --git a/${name} b/${name}\n`)
        }),
      { git: true },
      30_000,
    )
  }
}
