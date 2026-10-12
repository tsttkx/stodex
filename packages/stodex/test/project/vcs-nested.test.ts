import { expect } from "bun:test"
import { Effect } from "effect"
import path from "node:path"
import { CrossSpawnSpawner } from "@stodex-ai/core/cross-spawn-spawner"
import { FSUtil } from "@stodex-ai/core/fs-util"
import { LayerNode } from "@stodex-ai/core/effect/layer-node"
import { EventV2Bridge } from "../../src/event-v2-bridge"
import { Git } from "../../src/git"
import { Vcs } from "../../src/project/vcs"
import { provideInstance, TestInstance, tmpdirScoped } from "../fixture/fixture"
import { testEffect } from "../lib/effect"

const it = testEffect(
  LayerNode.compile(LayerNode.group([Vcs.node, Git.node, EventV2Bridge.node, FSUtil.node, CrossSpawnSpawner.node])),
)

for (const operation of ["status", "diff", "raw"] as const) {
  it.instance(
    `${operation} preserves untracked contents and root-relative paths from a nested instance`,
    () =>
      Effect.gen(function* () {
        const instance = yield* TestInstance
        const fs = yield* FSUtil.Service
        const vcs = yield* Vcs.Service
        const nested = path.join(instance.directory, "nested")
        yield* fs.writeWithDirs(path.join(nested, "added.txt"), "first line\nsecond line\n")
        yield* fs.writeFileString(path.join(instance.directory, "outside.txt"), "outside content\n")
        if (operation === "raw") {
          const raw = yield* vcs.diffRaw().pipe(provideInstance(nested))
          expect(raw).toContain("+first line")
          expect(raw).toContain("+second line")
          expect(raw).toContain("b/nested/added.txt")
          expect(raw).not.toContain("outside content")
          return
        }
        const files = operation === "status"
          ? yield* vcs.status().pipe(provideInstance(nested))
          : yield* vcs.diff("git").pipe(provideInstance(nested))
        expect(files).toHaveLength(1)
        expect(files[0]).toMatchObject({ file: "nested/added.txt", status: "added", additions: 2, deletions: 0 })
        if (operation === "diff") {
          expect(files[0]).toHaveProperty("patch", expect.stringContaining("+first line"))
          expect(files[0]).toHaveProperty("patch", expect.stringContaining("+second line"))
        }
      }),
    { git: true },
  )
}

it.instance(
  "branch diffs resolve nested untracked files against the worktree",
  () =>
    Effect.gen(function* () {
      const instance = yield* TestInstance
      const fs = yield* FSUtil.Service
      const git = yield* Git.Service
      const vcs = yield* Vcs.Service
      expect((yield* git.run(["branch", "-M", "main"], { cwd: instance.directory })).exitCode).toBe(0)
      expect((yield* git.run(["checkout", "-b", "feature"], { cwd: instance.directory })).exitCode).toBe(0)
      const nested = path.join(instance.directory, "nested")
      yield* fs.writeWithDirs(path.join(nested, "added.txt"), "branch addition\n")
      const files = yield* vcs.diff("branch").pipe(provideInstance(nested))
      expect(files).toHaveLength(1)
      expect(files[0]).toMatchObject({ file: "nested/added.txt", additions: 1, deletions: 0 })
      expect(files[0]).toHaveProperty("patch", expect.stringContaining("+branch addition"))
    }),
  { git: true },
)

it.instance(
  "repository diff.relative settings do not change VCS path identity or tracked statistics",
  () =>
    Effect.gen(function* () {
      const instance = yield* TestInstance
      const fs = yield* FSUtil.Service
      const git = yield* Git.Service
      const vcs = yield* Vcs.Service
      const nested = path.join(instance.directory, "nested")
      const file = path.join(nested, "tracked.txt")
      yield* fs.writeWithDirs(file, "before\n")
      expect((yield* git.run(["add", "."], { cwd: instance.directory })).exitCode).toBe(0)
      expect((yield* git.run(["commit", "--no-gpg-sign", "-m", "fixture"], { cwd: instance.directory })).exitCode).toBe(
        0,
      )
      expect((yield* git.run(["config", "diff.relative", "true"], { cwd: instance.directory })).exitCode).toBe(0)
      yield* fs.writeFileString(file, "after\n")
      const status = yield* vcs.status().pipe(provideInstance(nested))
      const files = yield* vcs.diff("git").pipe(provideInstance(nested))
      expect(status).toEqual([{ file: "nested/tracked.txt", status: "modified", additions: 1, deletions: 1 }])
      expect(files).toHaveLength(1)
      expect(files[0]).toMatchObject({ file: "nested/tracked.txt", additions: 1, deletions: 1 })
      expect(files[0]).toHaveProperty("patch", expect.stringContaining("b/nested/tracked.txt"))
      expect(files[0]).toHaveProperty("patch", expect.stringContaining("+after"))
    }),
  { git: true },
)

it.instance(
  "nested diffs retain contents before the repository has its first commit",
  () =>
    Effect.gen(function* () {
      const instance = yield* TestInstance
      const fs = yield* FSUtil.Service
      const git = yield* Git.Service
      const vcs = yield* Vcs.Service
      expect((yield* git.run(["checkout", "--orphan", "empty"], { cwd: instance.directory })).exitCode).toBe(0)
      expect(yield* git.hasHead(instance.directory)).toBe(false)
      const nested = path.join(instance.directory, "nested")
      yield* fs.writeWithDirs(path.join(nested, "first.txt"), "first commit content\n")
      const files = yield* vcs.diff("git").pipe(provideInstance(nested))
      expect(files).toHaveLength(1)
      expect(files[0]).toMatchObject({ file: "nested/first.txt", additions: 1, deletions: 0 })
      expect(files[0]).toHaveProperty("patch", expect.stringContaining("+first commit content"))
      expect(yield* vcs.diffRaw().pipe(provideInstance(nested))).toContain("+first commit content")
    }),
  { git: true },
)

it.instance(
  "nested diffs resolve files inside the active linked worktree",
  () =>
    Effect.gen(function* () {
      const instance = yield* TestInstance
      const fs = yield* FSUtil.Service
      const git = yield* Git.Service
      const vcs = yield* Vcs.Service
      const linked = path.join(yield* tmpdirScoped(), "linked")
      expect(
        (yield* git.run(["worktree", "add", "-b", "linked", linked, "HEAD"], { cwd: instance.directory })).exitCode,
      ).toBe(0)
      const nested = path.join(linked, "nested")
      yield* fs.writeWithDirs(path.join(nested, "added.txt"), "linked content\n")
      yield* fs.writeWithDirs(path.join(instance.directory, "nested", "added.txt"), "main content\n")
      const files = yield* vcs.diff("git").pipe(provideInstance(nested))
      expect(files).toHaveLength(1)
      expect(files[0]).toMatchObject({ file: "nested/added.txt", additions: 1, deletions: 0 })
      expect(files[0]).toHaveProperty("patch", expect.stringContaining("+linked content"))
      expect(files[0]).not.toHaveProperty("patch", expect.stringContaining("main content"))
    }),
  { git: true },
)

it.instance(
  "effective Git quoting keeps Unicode patches separate from similar octal-digit names",
  () =>
    Effect.gen(function* () {
      const instance = yield* TestInstance
      const fs = yield* FSUtil.Service
      const git = yield* Git.Service
      const vcs = yield* Vcs.Service
      yield* fs.writeFileString(path.join(instance.directory, "中.txt"), "unicode before\n")
      yield* fs.writeFileString(path.join(instance.directory, "344270255.txt"), "digits before\n")
      expect((yield* git.run(["add", "."], { cwd: instance.directory })).exitCode).toBe(0)
      expect((yield* git.run(["commit", "--no-gpg-sign", "-m", "fixture"], { cwd: instance.directory })).exitCode).toBe(
        0,
      )
      expect((yield* git.run(["config", "core.quotePath", "true"], { cwd: instance.directory })).exitCode).toBe(0)
      yield* fs.writeFileString(path.join(instance.directory, "中.txt"), "unicode after\n")
      yield* fs.writeFileString(path.join(instance.directory, "344270255.txt"), "digits after\n")
      const files = yield* vcs.diff("git")
      expect(files).toHaveLength(2)
      expect(files.find((file) => file.file === "中.txt")?.patch).toContain("+unicode after")
      expect(files.find((file) => file.file === "中.txt")?.patch).not.toContain("digits")
      expect(files.find((file) => file.file === "344270255.txt")?.patch).toContain("+digits after")
      expect(files.find((file) => file.file === "344270255.txt")?.patch).not.toContain("unicode")
    }),
  { git: true },
)
