import { afterEach, expect } from "bun:test"
import { LayerNode } from "@stodex-ai/core/effect/layer-node"
import { FSUtil } from "@stodex-ai/core/fs-util"
import { CrossSpawnSpawner } from "@stodex-ai/core/cross-spawn-spawner"
import { Effect } from "effect"
import path from "node:path"
import { disposeAllInstances, TestInstance } from "../fixture/fixture"
import { testEffect } from "../lib/effect"
import { Vcs } from "../../src/project/vcs"
import { Git } from "../../src/git"
import { EventV2Bridge } from "../../src/event-v2-bridge"

const it = testEffect(
  LayerNode.compile(LayerNode.group([Vcs.node, Git.node, EventV2Bridge.node, FSUtil.node, CrossSpawnSpawner.node])),
)
afterEach(disposeAllInstances)

it.instance(
  "Web review separates partial staging, preserves binary and Unicode paths, and never writes the index",
  () =>
    Effect.gen(function* () {
      const instance = yield* TestInstance
      const vcs = yield* Vcs.Service
      const git = yield* Git.Service
      const fs = yield* FSUtil.Service
      const run = (args: string[]) =>
        git
          .run(args, { cwd: instance.directory })
          .pipe(Effect.tap((result) => Effect.sync(() => expect(result.exitCode).toBe(0))))
      yield* fs.writeWithDirs(path.join(instance.directory, "中文 space.txt"), "base\n")
      yield* fs.writeWithDirs(path.join(instance.directory, "binary.dat"), "a\0b")
      yield* run(["add", "."])
      yield* run(["commit", "-m", "base files"])
      yield* fs.writeWithDirs(path.join(instance.directory, "中文 space.txt"), "staged\n")
      yield* fs.writeWithDirs(path.join(instance.directory, "binary.dat"), "a\0c")
      yield* run(["add", "."])
      yield* fs.writeWithDirs(path.join(instance.directory, "中文 space.txt"), "working\n")
      yield* fs.writeWithDirs(path.join(instance.directory, "new.txt"), "new\n")
      const index = (yield* run(["write-tree"])).text()
      const status = (yield* run(["status", "--porcelain=v1"])).text()
      const staged = yield* vcs.review({ mode: "staged" })
      expect(staged.diffs.map((diff) => diff.file).toSorted()).toEqual(["binary.dat", "中文 space.txt"].toSorted())
      expect(staged.diffs.find((diff) => diff.file === "中文 space.txt")?.patch).toContain("+staged")
      expect(staged.diffs.find((diff) => diff.file === "binary.dat")?.patch).toContain("Binary files")
      const unstaged = yield* vcs.review({ mode: "unstaged" })
      expect(unstaged.diffs.map((diff) => diff.file).toSorted()).toEqual(["new.txt", "中文 space.txt"].toSorted())
      expect(unstaged.diffs.find((diff) => diff.file === "中文 space.txt")?.patch).toContain("-staged\n+working")
      expect(unstaged.diffs.find((diff) => diff.file === "new.txt")).toMatchObject({
        additions: 1,
        deletions: 0,
        status: "added",
      })
      const history = yield* vcs.review({ mode: "history" })
      expect(history.commits[0].title).toBe("base files")
      expect(history.commits[0].id).toMatch(/^[a-f0-9]{40}$/)
      expect(history.commits[0].timestamp).toBeGreaterThan(0)
      const committed = yield* vcs.review({ mode: "commit", commit: history.commits[0].id })
      expect(committed.diffs.find((diff) => diff.file === "中文 space.txt")?.patch).toContain("+base")
      expect(committed.diffs.find((diff) => diff.file === "binary.dat")?.status).toBe("added")
      expect((yield* run(["write-tree"])).text()).toBe(index)
      expect((yield* run(["status", "--porcelain=v1"])).text()).toBe(status)
    }),
  { git: true },
  30_000,
)

it.instance(
  "Web review returns commit history pages without duplicate records",
  () =>
    Effect.gen(function* () {
      const instance = yield* TestInstance
      const vcs = yield* Vcs.Service
      const git = yield* Git.Service
      const fs = yield* FSUtil.Service
      for (let index = 0; index < 52; index++) {
        yield* fs.writeWithDirs(path.join(instance.directory, "history.txt"), String(index))
        yield* git.run(["add", "history.txt"], { cwd: instance.directory })
        const commit = yield* git.run(["commit", "-m", `revision-${index}`], { cwd: instance.directory })
        expect(commit.exitCode).toBe(0)
      }
      const first = yield* vcs.review({ mode: "history" })
      const second = yield* vcs.review({ mode: "history", offset: 50 })
      expect(first.commits).toHaveLength(50)
      expect(first.more).toBe(true)
      expect(first.commits[0].title).toBe("revision-51")
      expect(second.commits[0].title).toBe("revision-1")
      expect(second.more).toBe(false)
      expect(new Set([...first.commits, ...second.commits].map((item) => item.id)).size).toBe(
        first.commits.length + second.commits.length,
      )
    }),
  { git: true },
  60_000,
)

it.instance("Web review handles non-Git directories", () =>
  Effect.gen(function* () {
    const vcs = yield* Vcs.Service
    for (const mode of ["staged", "unstaged", "history"] as const)
      expect(yield* vcs.review({ mode })).toEqual({ diffs: [], commits: [], more: false })
  }),
)
