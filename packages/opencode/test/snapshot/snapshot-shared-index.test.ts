import { expect } from "bun:test"
import fs from "node:fs/promises"
import path from "node:path"
import { Deferred, Effect, Fiber, Layer } from "effect"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { Git } from "@opencode-ai/core/git"
import { AppProcess } from "@opencode-ai/core/process"
import { AbsolutePath, RelativePath } from "@opencode-ai/core/schema"
import { SnapshotFiles } from "@opencode-ai/core/snapshot-files"
import { Snapshot } from "../../src/snapshot"
import { testInstanceStoreLayer, TestInstance } from "../fixture/fixture"
import { testEffect } from "../lib/effect"

const observed: {
  gitdir?: string
  checkout?: Effect.Effect<void>
  holding: boolean
  interleaved: string[][]
} = { holding: false, interleaved: [] }

const processLayer = Layer.effect(
  AppProcess.Service,
  Effect.gen(function* () {
    const actual = yield* AppProcess.Service
    return AppProcess.Service.of({
      ...actual,
      run: (command, options) =>
        Effect.gen(function* () {
          if (command._tag !== "StandardCommand" || command.command !== "git")
            return yield* actual.run(command, options)
          const gitdir = command.args[command.args.indexOf("--git-dir") + 1]
          if (command.args.includes("--git-dir") && gitdir?.includes(`${path.sep}snapshot${path.sep}`)) {
            observed.gitdir ??= gitdir
            if (gitdir === observed.gitdir) {
              if (observed.holding) observed.interleaved.push([...command.args])
              if (command.args.includes("checkout-index") && observed.checkout) {
                observed.holding = true
                yield* observed.checkout
                observed.holding = false
              }
            }
          }
          return yield* actual.run(command, options)
        }),
    })
  }),
).pipe(Layer.provide(LayerNode.compile(AppProcess.node)))

const it = testEffect(
  Layer.mergeAll(
    LayerNode.compile(LayerNode.group([Snapshot.node, Git.node]), [[AppProcess.node, processLayer]]),
    testInstanceStoreLayer,
  ),
)

it.instance(
  "Core capture waits for the Legacy restore transaction while another index remains available",
  () =>
    Effect.gen(function* () {
      observed.gitdir = undefined
      observed.checkout = undefined
      observed.holding = false
      observed.interleaved = []
      const tmp = yield* TestInstance
      const snapshot = yield* Snapshot.Service
      const git = yield* Git.Service
      const source = path.join(tmp.directory, "source.txt")
      const runtime = path.join(tmp.directory, ".stodex/local/coordinator.sqlite")
      yield* Effect.promise(async () => {
        await fs.mkdir(path.dirname(runtime), { recursive: true })
        await fs.writeFile(runtime, "live runtime state")
        await fs.writeFile(source, "original source\n")
      })
      const before = yield* snapshot.track()
      expect(before).toBeDefined()
      expect(observed.gitdir).toBeDefined()
      if (!before || !observed.gitdir) return
      const repository = new Git.Repository({
        worktree: AbsolutePath.make(tmp.directory),
        gitDirectory: AbsolutePath.make(observed.gitdir),
        commonDirectory: AbsolutePath.make(observed.gitdir),
      })
      const independent = yield* git.repo.create({
        worktree: repository.worktree,
        gitDirectory: AbsolutePath.make(path.join(tmp.directory, ".git/independent-snapshot")),
      })
      yield* Effect.promise(() => fs.writeFile(source, "source before restore\n"))
      const entered = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      const completed = yield* Deferred.make<void>()
      observed.checkout = Deferred.succeed(entered, undefined).pipe(Effect.andThen(Deferred.await(release)))
      const restore = yield* snapshot.restore(before).pipe(Effect.forkChild)
      yield* Deferred.await(entered)
      const capture = yield* git.tree
        .capture({ repository, scopes: [RelativePath.make(".")], exclude: SnapshotFiles.exclude })
        .pipe(
          Effect.tap(() => Deferred.succeed(completed, undefined)),
          Effect.forkChild,
        )
      yield* Effect.yieldNow
      // Complete real index work on another repository while the shared one is held.
      // This also detects accidentally serializing every repository behind one lock.
      yield* git.tree.capture({
        repository: independent,
        scopes: [RelativePath.make("source.txt")],
      })
      expect(yield* Deferred.isDone(completed)).toBe(false)
      expect(observed.interleaved).toEqual([])
      expect(yield* Effect.promise(() => fs.readFile(source, "utf8"))).toBe("source before restore\n")
      yield* Deferred.succeed(release, undefined)
      yield* Fiber.join(restore)
      const captured = yield* Fiber.join(capture)
      observed.checkout = undefined
      expect(captured).toBe(Git.TreeID.make(before))
      expect(yield* Effect.promise(() => fs.readFile(source, "utf8"))).toBe("original source\n")
      expect(yield* Effect.promise(() => fs.readFile(runtime, "utf8"))).toBe("live runtime state")
    }),
  { git: true },
  30_000,
)
