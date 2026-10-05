import { afterEach, describe, expect } from "bun:test"
import path from "node:path"
import { Effect } from "effect"
import { disposeAllInstances, TestInstance, tmpdirScoped } from "../fixture/fixture"
import { testEffect } from "../lib/effect"
import { httpApiLayer, requestInDirectory } from "./httpapi-layer"

const it = testEffect(httpApiLayer)
const git = Effect.fn("WorktreeStatusTest.git")(function* (directory: string, args: string[]) {
  const result = yield* Effect.promise(async () => {
    const child = Bun.spawn(["git", ...args], { cwd: directory, stdout: "pipe", stderr: "pipe" })
    const [code, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ])
    if (code !== 0) throw new Error(`git ${args.join(" ")}: ${stderr}`)
    return stdout.trim()
  })
  return result
})

afterEach(disposeAllInstances)

describe("worktree status HttpApi", () => {
  for (const state of ["clean", "committed", "reverted", "merged", "untracked", "hidden-untracked", "staged"] as const) {
    it.instance(
      `detects ${state} work before deletion or reset`,
      () =>
        Effect.gen(function* () {
          const root = (yield* TestInstance).directory
          yield* git(root, ["branch", "-M", "main"])
          const directory = path.join(root, "status-worktree")
          yield* git(root, ["worktree", "add", "-b", "status-review", directory, "main"])
          if (state === "hidden-untracked") yield* git(root, ["config", "status.showUntrackedFiles", "no"])
          if (state !== "clean") {
            yield* Effect.promise(() => Bun.write(path.join(directory, "unique.txt"), "work to preserve\n"))
          }
          if (["committed", "reverted", "merged", "staged"].includes(state)) {
            yield* git(directory, ["add", "unique.txt"])
          }
          if (["committed", "reverted", "merged"].includes(state)) {
            yield* git(directory, ["commit", "-m", "unique work"])
          }
          if (state === "reverted") yield* git(directory, ["revert", "--no-edit", "HEAD"])
          if (state === "merged") yield* git(root, ["merge", "--ff-only", "status-review"])

          // A clean index is not evidence that the branch has no unique commits.
          if (state === "committed" || state === "reverted") {
            const files = yield* requestInDirectory("/vcs/status", directory)
            expect(files.status).toBe(200)
            expect(yield* files.json).toEqual([])
            expect(yield* git(directory, ["rev-list", "--count", "main..HEAD"])).toBe(state === "reverted" ? "2" : "1")
          }
          const response = yield* requestInDirectory("/experimental/worktree/status", directory)
          expect(response.status).toBe(200)
          expect(yield* response.json).toEqual({
            changedFiles: state === "untracked" || state === "hidden-untracked" || state === "staged" ? 1 : 0,
            commits: state === "committed" ? 1 : state === "reverted" ? 2 : 0,
          })
        }),
      { git: true },
    )
  }

  it.instance(
    "detects submodule work even when git display configuration hides it",
    () =>
      Effect.gen(function* () {
        const root = (yield* TestInstance).directory
        const source = yield* tmpdirScoped({ git: true })
        yield* git(root, ["branch", "-M", "main"])
        yield* git(root, ["-c", "protocol.file.allow=always", "submodule", "add", source, "dep"])
        yield* git(root, ["commit", "-m", "add dependency"])
        const directory = path.join(root, "status-worktree")
        yield* git(root, ["worktree", "add", "-b", "status-review", directory, "main"])
        yield* git(directory, ["-c", "protocol.file.allow=always", "submodule", "update", "--init"])
        yield* git(root, ["config", "submodule.dep.ignore", "all"])
        yield* Effect.promise(() => Bun.write(path.join(directory, "dep", "unique.txt"), "submodule work\n"))
        const response = yield* requestInDirectory("/experimental/worktree/status", directory)
        expect(response.status).toBe(200)
        expect(yield* response.json).toEqual({ changedFiles: 1, commits: 0 })
      }),
    { git: true },
  )

  it.instance("reports unverifiable non-git state instead of claiming clean", () =>
    Effect.gen(function* () {
      const response = yield* requestInDirectory("/experimental/worktree/status", (yield* TestInstance).directory)
      expect(response.status).toBe(400)
      expect(yield* response.json).toMatchObject({ name: "WorktreeNotGitError" })
    }),
  )

  it.instance(
    "reports a missing default branch instead of claiming clean",
    () =>
      Effect.gen(function* () {
        const directory = (yield* TestInstance).directory
        yield* git(directory, ["branch", "-M", "unique"])
        yield* git(directory, ["config", "init.defaultBranch", "missing"])
        const response = yield* requestInDirectory("/experimental/worktree/status", directory)
        expect(response.status).toBe(400)
        expect(yield* response.json).toMatchObject({ name: "WorktreeStatusFailedError" })
      }),
    { git: true },
  )
})
