import { expect } from "bun:test"
import fs from "node:fs/promises"
import path from "node:path"
import { Deferred, Effect, Fiber, Layer } from "effect"
import { AppNodeBuilder } from "@stodex-ai/core/effect/app-node-builder"
import { Git } from "@stodex-ai/core/git"
import { AppProcess } from "@stodex-ai/core/process"
import { AbsolutePath, RelativePath } from "@stodex-ai/core/schema"
import { tmpdir } from "./fixture/tmpdir"
import { testEffect } from "./lib/effect"

const it = testEffect(AppNodeBuilder.build(Git.node))
const exclude = { pathspecs: ["runtime"], matches: (file: string) => file === "runtime" || file.startsWith("runtime/") }

for (const sparse of [false, true]) {
  it.live(`capture matches sequential refresh across scopes with sparse index ${sparse}`, () =>
    Effect.gen(function* () {
      const input = yield* fixture()
      const git = yield* Git.Service
      yield* Effect.promise(async () => {
        for (const file of ["first/tracked.txt", "first/deleted.txt", "first/staged.txt", "first/ignored.txt", "second/old.txt", "outside.txt"]) {
          await fs.mkdir(path.dirname(path.join(input.directory, file)), { recursive: true })
          await fs.writeFile(path.join(input.directory, file), "before\n")
        }
        await runGit(input.directory, ["add", "--all"])
        await runGit(input.directory, ["commit", "-m", "seed"])
        if (sparse) {
          await runGit(input.directory, ["sparse-checkout", "init", "--cone", "--sparse-index"])
          await runGit(input.directory, ["sparse-checkout", "set", "first"])
          await fs.mkdir(path.join(input.directory, "second"), { recursive: true })
        }
        await fs.writeFile(path.join(input.directory, "first/staged.txt"), "staged\n")
        await runGit(input.directory, ["add", "first/staged.txt"])
        await fs.writeFile(path.join(input.directory, "first/staged.txt"), "working\n")
        await fs.writeFile(path.join(input.directory, "first/tracked.txt"), "after\n")
        await fs.writeFile(path.join(input.directory, "outside.txt"), "outside working change\n")
        await fs.unlink(path.join(input.directory, "first/deleted.txt"))
        await fs.writeFile(path.join(input.directory, ".gitignore"), "**/ignored.txt\n")
        await fs.writeFile(path.join(input.directory, "first/ignored.txt"), "ignored update\n")
        await fs.writeFile(path.join(input.directory, "first/large.bin"), "x".repeat(128))
        for (const file of ["first/bracket[1].txt", "second/space name.txt", "second/-dash.txt", "second/中文.txt"]) {
          await fs.writeFile(path.join(input.directory, file), "new\n")
        }
      })
      const sourceIndex = yield* Effect.promise(() => fs.readFile(path.join(input.source.gitDirectory, "index")))
      const candidate = yield* git.repo.create({ worktree: input.source.worktree, gitDirectory: AbsolutePath.make(path.join(input.root, "candidate")), seed: input.source })
      const control = yield* git.repo.create({ worktree: input.source.worktree, gitDirectory: AbsolutePath.make(path.join(input.root, "control")), seed: input.source })
      const scopes = [RelativePath.make("first"), RelativePath.make("second"), RelativePath.make("first")]
      const options = { scopes, ignores: input.source, exclude, maximumUntrackedFileBytes: 32 }
      for (const scope of scopes) yield* git.index.refresh({ ...options, repository: control, scope })
      const expected = yield* git.tree.write(control)
      const actual = yield* git.tree.capture({ ...options, repository: candidate })
      expect(actual).toBe(expected)
      const files = (yield* Effect.promise(() => runGit(input.directory, ["--git-dir", candidate.gitDirectory, "ls-tree", "-r", "--name-only", actual]))).split("\n")
      expect(files).toContain("first/bracket[1].txt")
      expect(files).toContain("second/space name.txt")
      expect(files).toContain("second/-dash.txt")
      expect(files).not.toContain("first/deleted.txt")
      expect(files).not.toContain("first/ignored.txt")
      expect(files).not.toContain("first/large.bin")
      expect(yield* Effect.promise(() => runGit(input.directory, ["--git-dir", candidate.gitDirectory, "show", `${actual}:first/staged.txt`]))).toBe("working")
      expect(yield* Effect.promise(() => runGit(input.directory, ["--git-dir", candidate.gitDirectory, "show", `${actual}:outside.txt`]))).toBe("before")
      yield* Effect.promise(() => fs.writeFile(path.join(input.directory, "first/tracked.txt"), "later\n"))
      yield* git.tree.restore({ repository: candidate, files: new Map([[RelativePath.make("first/tracked.txt"), actual]]) })
      expect(yield* Effect.promise(() => fs.readFile(path.join(input.directory, "first/tracked.txt"), "utf8"))).toBe("after\n")
      expect(yield* Effect.promise(() => fs.readFile(path.join(input.source.gitDirectory, "index")))).toEqual(sourceIndex)
    }),
  )
}

it.live("a bulk private capture matches native Git staging, including filters and file transitions", () =>
  Effect.gen(function* () {
    const input = yield* fixture()
    const git = yield* Git.Service
    yield* Effect.promise(async () => {
      await fs.writeFile(path.join(input.directory, ".gitattributes"), "*.txt text eol=lf\n")
      await fs.writeFile(path.join(input.directory, ".gitignore"), "ignored.bin\n")
      await fs.writeFile(path.join(input.directory, "deleted"), "old\n")
      await fs.writeFile(path.join(input.directory, "replaced"), "old\n")
      await runGit(input.directory, ["add", "."])
      await runGit(input.directory, ["commit", "-m", "seed"])
      await fs.unlink(path.join(input.directory, "deleted"))
      await fs.unlink(path.join(input.directory, "replaced"))
      await fs.mkdir(path.join(input.directory, "replaced"))
      await fs.writeFile(path.join(input.directory, "replaced", "literal[é].txt"), "normalized\r\n")
      await fs.writeFile(path.join(input.directory, "ignored.bin"), "ignored")
      await Promise.all(Array.from({ length: 270 }, (_, i) =>
        fs.writeFile(path.join(input.directory, `new-${i}.bin`), Buffer.from([0, i >>> 8, i & 255]))))
      const nested = path.join(input.directory, "nested")
      await fs.mkdir(nested)
      await runGit(nested, ["init", "--quiet"])
      await runGit(nested, ["-c", "user.name=Test", "-c", "user.email=test@example.test", "-c", "commit.gpgsign=false",
        "commit", "--allow-empty", "-m", "gitlink"])
    })
    const index = yield* Effect.promise(() => fs.readFile(path.join(input.source.gitDirectory, "index")))
    const candidate = yield* git.repo.create({ worktree: input.source.worktree, gitDirectory: AbsolutePath.make(path.join(input.root, "candidate")), seed: input.source })
    const control = yield* git.repo.create({ worktree: input.source.worktree, gitDirectory: AbsolutePath.make(path.join(input.root, "control")), seed: input.source })
    const actual = yield* git.tree.capture({ repository: candidate, ignores: input.source, scopes: [RelativePath.make(".")], exclude })
    const expected = yield* Effect.promise(async () => {
      const args = ["--git-dir", control.gitDirectory, "--work-tree", input.directory]
      await runGit(input.directory, [...args, "add", "--all", "--sparse", "--", "."])
      return runGit(input.directory, [...args, "write-tree"])
    })
    expect(actual).toBe(Git.TreeID.make(expected))
    const args = ["--git-dir", candidate.gitDirectory, "--work-tree", input.directory]
    expect(yield* Effect.promise(() => runGit(input.directory, [...args, "ls-tree", actual, "nested"]))).toMatch(/^160000 commit /)
    expect(yield* Effect.promise(() => runGit(input.directory, [...args, "cat-file", "-s", `${actual}:replaced/literal[é].txt`]))).toBe("11")
    expect(yield* Effect.promise(() => runGit(input.directory, [...args, "ls-tree", actual, "ignored.bin", "deleted"]))).toBe("")
    expect(yield* Effect.promise(() => fs.readFile(path.join(input.source.gitDirectory, "index")))).toEqual(index)
  }),
)

it.live("purging an excluded gitlink re-reads newly exposed child paths", () =>
  Effect.gen(function* () {
    const input = yield* fixture()
    const git = yield* Git.Service
    yield* Effect.promise(async () => {
      await fs.mkdir(path.join(input.directory, "nested"))
      await fs.writeFile(path.join(input.directory, "nested/child.txt"), "child\n")
      const commit = await runGit(input.directory, ["rev-parse", "HEAD"])
      await runGit(input.directory, ["update-index", "--add", "--cacheinfo", `160000,${commit},nested`])
    })
    const sourceIndex = yield* Effect.promise(() => fs.readFile(path.join(input.source.gitDirectory, "index")))
    const repository = yield* git.repo.create({ worktree: input.source.worktree, gitDirectory: AbsolutePath.make(path.join(input.root, "candidate")), seed: input.source })
    expect(yield* Effect.promise(() => runGit(input.directory, ["--git-dir", repository.gitDirectory, "ls-files", "--others", "--exclude-standard", "--", "nested"]))).toBe("")
    const actual = yield* git.tree.capture({ repository, scopes: [RelativePath.make("nested")], exclude: { pathspecs: ["nested"], matches: (file) => file === "nested" } })
    expect(yield* Effect.promise(() => runGit(input.directory, ["--git-dir", repository.gitDirectory, "ls-tree", "-r", "--name-only", actual]))).toBe("nested/child.txt")
    expect(yield* Effect.promise(() => fs.readFile(path.join(input.source.gitDirectory, "index")))).toEqual(sourceIndex)
  }),
)

it.live("capture preserves an actual dirty submodule as a gitlink", () =>
  Effect.gen(function* () {
    const input = yield* fixture()
    const git = yield* Git.Service
    yield* Effect.promise(async () => {
      const origin = path.join(input.root, "submodule-origin")
      await fs.mkdir(origin)
      await runGit(origin, ["init", "--quiet"])
      await runGit(origin, ["config", "user.email", "test@stodex.test"])
      await runGit(origin, ["config", "user.name", "Test"])
      await fs.writeFile(path.join(origin, "child.txt"), "before\n")
      await runGit(origin, ["add", "."])
      await runGit(origin, ["-c", "commit.gpgsign=false", "commit", "-m", "child"])
      await runGit(input.directory, ["-c", "protocol.file.allow=always", "submodule", "add", origin, "nested"])
      await fs.writeFile(path.join(input.directory, "nested/child.txt"), "dirty submodule\n")
      await fs.writeFile(path.join(input.directory, "nested/new.txt"), "untracked child\n")
    })
    const expected = yield* git.tree.write(input.source)
    const sourceIndex = yield* Effect.promise(() => fs.readFile(path.join(input.source.gitDirectory, "index")))
    const repository = yield* git.repo.create({ worktree: input.source.worktree, gitDirectory: AbsolutePath.make(path.join(input.root, "candidate")), seed: input.source })
    const actual = yield* git.tree.capture({ repository, scopes: [RelativePath.make(".")], exclude })
    expect(actual).toBe(expected)
    expect(yield* Effect.promise(() => runGit(input.directory, ["--git-dir", repository.gitDirectory, "ls-tree", actual, "nested"]))).toMatch(/^160000 commit [a-f0-9]+\tnested$/)
    expect(yield* Effect.promise(() => fs.readFile(path.join(input.source.gitDirectory, "index")))).toEqual(sourceIndex)
  }),
)

it.live("purge failure keeps precedence over a concurrent invalid read and releases the lock", () =>
  Effect.gen(function* () {
    const input = yield* fixture()
    const git = yield* Git.Service
    const error = yield* git.tree.capture({ repository: input.source, scopes: [RelativePath.make(":(bad-read)file")],
      exclude: { pathspecs: [":(bad-purge)file"], matches: () => false } }).pipe(Effect.flip)
    expect(error).toBeInstanceOf(Git.OperationError)
    expect(error.operation).toBe("refresh")
    expect(error.message).toContain("bad-purge")
    expect(yield* git.tree.capture({ repository: input.source, scopes: [], exclude })).toBeString()
  }),
)

for (const removed of [false, true]) {
  it.live(`read failure preserves successful purge mutations ${removed}`, () =>
    Effect.gen(function* () {
      const input = yield* fixture()
      const git = yield* Git.Service
      if (removed) {
        yield* Effect.promise(async () => {
          await fs.writeFile(path.join(input.directory, "runtime"), "private\n")
          await runGit(input.directory, ["add", "runtime"])
        })
      }
      const error = yield* git.tree.capture({ repository: input.source, scopes: [RelativePath.make(":(bad-read)file")], exclude }).pipe(Effect.flip)
      expect(error).toBeInstanceOf(Git.OperationError)
      expect(error.operation).toBe("refresh")
      expect(error.message).toContain("bad-read")
      expect(yield* Effect.promise(() => runGit(input.directory, ["ls-files", "--cached", "--", "runtime"]))).toBe("")
      expect(yield* git.tree.capture({ repository: input.source, scopes: [], exclude })).toBeString()
    }),
  )
}

testEffect(Layer.empty).live("interrupting an in-flight read cancels its scope and releases the index lock", () =>
  Effect.gen(function* () {
    const input = yield* fixture()
    const proc = yield* AppProcess.Service.pipe(Effect.provide(AppNodeBuilder.build(AppProcess.node)))
    const started = yield* Deferred.make<void>()
    const released = yield* Deferred.make<void>()
    const state = { gate: true }
    const layer = AppNodeBuilder.build(Git.node, [[AppProcess.node, Layer.succeed(AppProcess.Service, AppProcess.Service.of({
      ...proc,
      run: (command, options) => {
        if (command._tag !== "StandardCommand" || !command.args.includes("diff-files") || !state.gate) return proc.run(command, options)
        state.gate = false
        // Execute real Git, then hold the result to interrupt deterministically
        // while capture still owns its structured read and index transaction.
        return proc.run(command, options).pipe(
          Effect.tap(() => Deferred.succeed(started, undefined).pipe(Effect.andThen(Effect.never))),
          Effect.ensuring(Deferred.succeed(released, undefined)),
        )
      },
    }))]])
    yield* Effect.gen(function* () {
      const git = yield* Git.Service
      const pending = yield* git.tree.capture({ repository: input.source, scopes: [RelativePath.make(".")], exclude }).pipe(Effect.forkChild)
      yield* Deferred.await(started).pipe(Effect.timeout("5 seconds"))
      yield* Fiber.interrupt(pending)
      yield* Deferred.await(released).pipe(Effect.timeout("5 seconds"))
      expect(yield* git.tree.capture({ repository: input.source, scopes: [RelativePath.make(".")], exclude }).pipe(Effect.timeout("5 seconds"))).toBeString()
      expect(yield* Effect.promise(() => fs.access(path.join(input.source.gitDirectory, "index.lock")).then(() => true, () => false))).toBe(false)
    }).pipe(Effect.provide(layer))
  }),
)

function fixture() {
  return Effect.gen(function* () {
    const tmp = yield* Effect.acquireRelease(Effect.promise(() => tmpdir()), (tmp) => Effect.promise(() => tmp[Symbol.asyncDispose]()))
    const directory = path.join(tmp.path, "project")
    yield* Effect.promise(async () => {
      await fs.mkdir(directory)
      await runGit(directory, ["init", "--quiet"])
      for (const [key, value] of [["core.fsmonitor", "false"], ["core.autocrlf", "false"], ["commit.gpgsign", "false"], ["user.email", "test@stodex.test"], ["user.name", "Test"]]) {
        await runGit(directory, ["config", key!, value!])
      }
      await runGit(directory, ["commit", "--allow-empty", "-m", "root"])
    })
    const source = new Git.Repository({ worktree: AbsolutePath.make(directory), gitDirectory: AbsolutePath.make(path.join(directory, ".git")), commonDirectory: AbsolutePath.make(path.join(directory, ".git")) })
    return { root: tmp.path, directory, source }
  })
}

async function runGit(cwd: string, args: string[]) {
  const child = Bun.spawn(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe", windowsHide: true })
  const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()])
  if (code !== 0) throw new Error(`git ${args.join(" ")} failed: ${stderr}`)
  return stdout.trim()
}
