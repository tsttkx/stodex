import { $ } from "bun"
import { describe, expect } from "bun:test"
import fs from "fs/promises"
import path from "path"
import { Deferred, Effect, Fiber, Layer } from "effect"
import { AppNodeBuilder } from "@opencode-ai/core/effect/app-node-builder"
import { Global } from "@opencode-ai/core/global"
import { Git } from "@opencode-ai/core/git"
import { Location } from "@opencode-ai/core/location"
import { AbsolutePath, RelativePath } from "@opencode-ai/core/schema"
import { Snapshot } from "@opencode-ai/core/snapshot"
import { Hash } from "@opencode-ai/core/util/hash"
import { tmpdir } from "./fixture/tmpdir"
import { testEffect } from "./lib/effect"

describe("Snapshot", () => {
  for (const mode of ["disabled", "enabled", "interrupted"] as const) {
    const snapshots = mode !== "disabled"
    testEffect(Layer.empty).live(
      `defers repository discovery until an enabled snapshot operation (${mode})`,
      () =>
        Effect.acquireUseRelease(
          Effect.promise(() => tmpdir()),
          (tmp) =>
            Effect.gen(function* () {
              const project = path.join(tmp.path, "project")
              yield* Effect.promise(async () => {
                await fs.mkdir(project)
                await fs.writeFile(path.join(project, "tracked.txt"), "before\n")
                await fs.writeFile(path.join(project, "stodex.json"), JSON.stringify({ snapshots }))
                await $`git init`.cwd(project).quiet()
                await $`git config core.fsmonitor false`.cwd(project).quiet()
              })
              const location = yield* Location.Service.pipe(
                Effect.provide(
                  AppNodeBuilder.build(
                    Location.boundNode(Location.Ref.make({ directory: AbsolutePath.make(project) })),
                  ),
                ),
              )
              const git = yield* Git.Service.pipe(Effect.provide(AppNodeBuilder.build(Git.node)))
              const discoveries: AbsolutePath[] = []
              const started = yield* Deferred.make<void>()
              yield* Effect.gen(function* () {
                const snapshot = yield* Snapshot.Service
                expect(discoveries).toEqual([])
                if (mode === "interrupted") {
                  const interrupted = yield* snapshot.capture().pipe(Effect.forkChild)
                  yield* Deferred.await(started)
                  yield* Fiber.interrupt(interrupted)
                }
                const before = yield* snapshot.capture()
                if (!snapshots) {
                  expect(before).toBeUndefined()
                  for (const operation of ["preview", "restore"] as const) {
                    const result = yield* snapshot[operation]({ files: new Map() }).pipe(Effect.flip)
                    expect(result.operation).toBe(operation)
                    expect(result.message).toBe("Snapshots are disabled")
                  }
                  expect(discoveries).toEqual([])
                  return
                }
                if (!before) throw new Error("Capture failed")
                yield* Effect.promise(() => fs.writeFile(path.join(project, "tracked.txt"), "after\n"))
                const after = yield* snapshot.capture()
                if (!after) throw new Error("Capture failed")
                const results = yield* Effect.all(
                  [snapshot.files({ from: before, to: after }), snapshot.diff({ from: before, to: after })],
                  { concurrency: "unbounded" },
                )
                expect(results[0]).toEqual([RelativePath.make("tracked.txt")])
                expect(results[1][0]?.patch).toContain("+after")
                yield* snapshot.restore({ files: new Map([[RelativePath.make("tracked.txt"), before]]) })
                expect(yield* read(path.join(project, "tracked.txt"))).toBe("before\n")
                expect(discoveries).toEqual(
                  Array.from({ length: mode === "interrupted" ? 2 : 1 }, () => location.project.directory),
                )
              }).pipe(
                Effect.provide(
                  AppNodeBuilder.build(Snapshot.node, [
                    [Location.node, Layer.succeed(Location.Service, location)],
                    [Global.node, Global.layerWith({ data: tmp.path, config: path.join(tmp.path, "config") })],
                    [
                      Git.node,
                      Layer.succeed(
                        Git.Service,
                        Git.Service.of({
                          ...git,
                          repo: {
                            ...git.repo,
                            discover: (directory) =>
                              Effect.gen(function* () {
                                discoveries.push(directory)
                                if (mode === "interrupted" && discoveries.length === 1) {
                                  yield* Deferred.succeed(started, undefined)
                                  yield* Effect.never
                                }
                                return yield* git.repo.discover(directory)
                              }),
                          },
                        }),
                      ),
                    ],
                  ]),
                ),
              )
            }),
          (tmp) => Effect.promise(() => tmp[Symbol.asyncDispose]()),
        ),
      60_000,
    )
  }

  testEffect(Layer.empty).live(
    "captures and restores Location-scoped changes in a directory starting with two dots",
    () =>
      Effect.acquireUseRelease(
        Effect.promise(() => tmpdir()),
        (tmp) =>
          Effect.gen(function* () {
            const project = path.join(tmp.path, "project")
            const location = path.join(project, "..scope")
            yield* Effect.promise(async () => {
              await fs.mkdir(location, { recursive: true })
              await fs.writeFile(path.join(location, "tracked.txt"), "one\n")
              await fs.writeFile(path.join(project, "outside.txt"), "outside\n")
              await $`git init`.cwd(project).quiet()
              await $`git config core.fsmonitor false`.cwd(project).quiet()
              await $`git config commit.gpgsign false`.cwd(project).quiet()
              await $`git config user.email test@opencode.test`.cwd(project).quiet()
              await $`git config user.name Test`.cwd(project).quiet()
              await $`git add .`.cwd(project).quiet()
              await $`git commit -m initial`.cwd(project).quiet()
            })

            const layer = snapshotLayer(tmp.path, location)
            yield* Effect.gen(function* () {
              const snapshot = yield* Snapshot.Service
              const before = yield* snapshot.capture()
              expect(before).toBeDefined()
              if (!before) return

              yield* Effect.promise(async () => {
                await fs.writeFile(path.join(location, "tracked.txt"), "two\n")
                await fs.writeFile(path.join(location, "added.txt"), "added\n")
                await fs.writeFile(path.join(project, "outside.txt"), "changed outside\n")
              })
              const after = yield* snapshot.capture()
              expect(after).toBeDefined()
              if (!after) return

              expect(yield* snapshot.files({ from: before, to: after })).toEqual([
                RelativePath.make("..scope/added.txt"),
                RelativePath.make("..scope/tracked.txt"),
              ])
              const plan = new Map([[RelativePath.make("..scope/tracked.txt"), before]])
              const preview = yield* snapshot.preview({ files: plan, context: 1 })
              expect(preview).toHaveLength(1)
              expect(preview[0]?.path).toBe(RelativePath.make("..scope/tracked.txt"))
              yield* snapshot.restore({ files: plan })
              expect(yield* read(path.join(location, "tracked.txt"))).toBe("one\n")
              expect(yield* read(path.join(location, "added.txt"))).toBe("added\n")
              expect(yield* read(path.join(project, "outside.txt"))).toBe("changed outside\n")
            }).pipe(Effect.provide(layer))
          }),
        (tmp) => Effect.promise(() => tmp[Symbol.asyncDispose]()),
      ),
  )

  testEffect(Layer.empty).live("treats capture outside Git as unavailable", () =>
    Effect.acquireUseRelease(
      Effect.promise(() => tmpdir()),
      (tmp) =>
        Effect.gen(function* () {
          yield* Effect.gen(function* () {
            const snapshot = yield* Snapshot.Service
            expect(yield* snapshot.capture()).toBeUndefined()
            const input = { from: Snapshot.ID.make("before"), to: Snapshot.ID.make("after") }
            const files = yield* snapshot.files(input).pipe(Effect.flip)
            expect(files.operation).toBe("files")
            expect(files.message).toBe("Project is not a Git repository")
            const diff = yield* snapshot.diff(input).pipe(Effect.flip)
            expect(diff.operation).toBe("diff")
            expect(diff.message).toBe("Project is not a Git repository")
            const result = yield* snapshot.checkout(Snapshot.ID.make("before")).pipe(Effect.flip)
            expect(result.operation).toBe("restore")
            expect(result.message).toBe("Project is not a Git repository")
          }).pipe(Effect.provide(snapshotLayer(tmp.path, tmp.path)))
        }),
      (tmp) => Effect.promise(() => tmp[Symbol.asyncDispose]()),
    ),
  )

  testEffect(Layer.empty).live("isolates snapshot indexes by canonical Git worktree", () =>
    Effect.acquireUseRelease(
      Effect.promise(() => tmpdir()),
      (tmp) =>
        Effect.gen(function* () {
          const project = path.join(tmp.path, "project")
          const linked = path.join(tmp.path, "linked")
          yield* Effect.promise(async () => {
            await fs.mkdir(project)
            await fs.writeFile(path.join(project, "tracked.txt"), "main\n")
            await $`git init`.cwd(project).quiet()
            await $`git config core.fsmonitor false`.cwd(project).quiet()
            await $`git config commit.gpgsign false`.cwd(project).quiet()
            await $`git config user.email test@opencode.test`.cwd(project).quiet()
            await $`git config user.name Test`.cwd(project).quiet()
            await $`git add .`.cwd(project).quiet()
            await $`git commit -m initial`.cwd(project).quiet()
            await $`git worktree add --detach ${linked} HEAD`.cwd(project).quiet()
          })

          const capture = (directory: string) =>
            Effect.gen(function* () {
              const snapshot = yield* Snapshot.Service
              return yield* snapshot.capture()
            }).pipe(Effect.provide(snapshotLayer(tmp.path, directory)))
          expect(yield* capture(project)).toBeDefined()
          expect(yield* capture(linked)).toBeDefined()

          const projectID = yield* Effect.gen(function* () {
            return (yield* Location.Service).project.id
          }).pipe(
            Effect.provide(
              AppNodeBuilder.build(Location.boundNode(Location.Ref.make({ directory: AbsolutePath.make(project) }))),
            ),
          )
          expect(
            yield* Effect.promise(() => fs.stat(path.join(tmp.path, "snapshot", projectID, Hash.fast(project)))),
          ).toBeDefined()
          expect(
            yield* Effect.promise(() => fs.stat(path.join(tmp.path, "snapshot", projectID, Hash.fast(linked)))),
          ).toBeDefined()
        }),
      (tmp) => Effect.promise(() => tmp[Symbol.asyncDispose]()),
    ),
  )

  testEffect(Layer.empty).live("checks out a legacy revert snapshot without removing unrelated files", () =>
    Effect.acquireUseRelease(
      Effect.promise(() => tmpdir()),
      (tmp) =>
        Effect.gen(function* () {
          const project = path.join(tmp.path, "project")
          yield* Effect.promise(async () => {
            await fs.mkdir(project)
            await fs.writeFile(path.join(project, "tracked.txt"), "one\n")
            await $`git init`.cwd(project).quiet()
            await $`git config core.fsmonitor false`.cwd(project).quiet()
            await $`git config commit.gpgsign false`.cwd(project).quiet()
            await $`git config user.email test@opencode.test`.cwd(project).quiet()
            await $`git config user.name Test`.cwd(project).quiet()
            await $`git add .`.cwd(project).quiet()
            await $`git commit -m initial`.cwd(project).quiet()
          })

          yield* Effect.gen(function* () {
            const snapshot = yield* Snapshot.Service
            const before = yield* snapshot.capture()
            expect(before).toBeDefined()
            if (!before) return
            yield* Effect.promise(async () => {
              await fs.writeFile(path.join(project, "tracked.txt"), "two\n")
              await fs.writeFile(path.join(project, "unrelated.txt"), "keep\n")
            })
            yield* snapshot.checkout(before)
            expect(yield* read(path.join(project, "tracked.txt"))).toBe("one\n")
            expect(yield* read(path.join(project, "unrelated.txt"))).toBe("keep\n")
          }).pipe(Effect.provide(snapshotLayer(tmp.path, project)))
        }),
      (tmp) => Effect.promise(() => tmp[Symbol.asyncDispose]()),
    ),
  )
})

function snapshotLayer(data: string, directory: string) {
  return AppNodeBuilder.build(Snapshot.node, [
    [Location.node, Location.boundNode(Location.Ref.make({ directory: AbsolutePath.make(directory) }))],
    [Global.node, Global.layerWith({ data, config: path.join(data, "config") })],
  ])
}

function read(file: string) {
  return Effect.promise(() => fs.readFile(file, "utf8")).pipe(Effect.map((content) => content.replaceAll("\r\n", "\n")))
}
