import { describe, expect } from "bun:test"
import path from "node:path"
import fs from "node:fs/promises"
import { ConfigProvider, Deferred, Effect, Fiber, Layer, Schedule } from "effect"
import { Config } from "@opencode-ai/core/config"
import { AppNodeBuilder } from "@opencode-ai/core/effect/app-node-builder"
import { CrossSpawnSpawner } from "@opencode-ai/core/cross-spawn-spawner"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { Watcher } from "@opencode-ai/core/filesystem/watcher"
import { EventV2 } from "@opencode-ai/core/event"
import { Location } from "@opencode-ai/core/location"
import { Project } from "@opencode-ai/core/project"
import { AbsolutePath } from "@opencode-ai/core/schema"
import { EventV2Bridge } from "../../src/event-v2-bridge"
import { Git } from "../../src/git"
import { Vcs } from "../../src/project/vcs"
import { provideInstance, TestInstance } from "../fixture/fixture"
import { awaitWithTimeout, testEffect } from "../lib/effect"

const it = testEffect(
  LayerNode.compile(LayerNode.group([Git.node, EventV2Bridge.node, EventV2.node, CrossSpawnSpawner.node])),
)

function withWatcher<A, E, R>(directory: string, body: Effect.Effect<A, E, R>) {
  return Effect.gen(function* () {
    const events = yield* EventV2.Service
    const layer = AppNodeBuilder.build(Watcher.node, [
      [EventV2.node, Layer.succeed(EventV2.Service, events)],
      [Config.node, Layer.succeed(Config.Service, Config.Service.of({ entries: () => Effect.succeed([]) }))],
      [
        Location.node,
        Layer.succeed(
          Location.Service,
          Location.Service.of({
            directory: AbsolutePath.make(directory),
            project: { id: Project.ID.global, directory: AbsolutePath.make(directory) },
            vcs: { type: "git", store: AbsolutePath.make(path.join(directory, ".git")) },
          }),
        ),
      ],
    ]).pipe(
      Layer.provide(
        ConfigProvider.layer(
          ConfigProvider.fromUnknown({
            OPENCODE_EXPERIMENTAL_FILEWATCHER: "true",
            OPENCODE_EXPERIMENTAL_DISABLE_FILEWATCHER: "false",
          }),
        ),
      ),
    )
    return yield* body.pipe(Effect.provide(layer), Effect.scoped)
  })
}

function changed<A, E, R>(file: string, trigger: Effect.Effect<A, E, R>, readiness = false) {
  return Effect.gen(function* () {
    const events = yield* EventV2Bridge.Service
    const observed = yield* Deferred.make<void>()
    const off = yield* events.listen((event) => {
      if (event.type !== Watcher.Event.Updated.type) return Effect.void
      if (typeof event.data !== "object" || event.data === null || !("file" in event.data) || event.data.file !== file)
        return Effect.void
      return Deferred.succeed(observed, undefined).pipe(Effect.asVoid)
    })
    yield* awaitWithTimeout(
      readiness
        ? Effect.raceFirst(Deferred.await(observed), trigger.pipe(Effect.repeat(Schedule.spaced("100 millis"))))
        : trigger.pipe(Effect.andThen(Deferred.await(observed))),
      `native watcher did not publish ${file}`,
      "8 seconds",
    ).pipe(Effect.ensuring(off))
  })
}

const fixture = Effect.fnUntraced(function* () {
  const instance = yield* TestInstance
  const git = yield* Git.Service
  const events = yield* EventV2Bridge.Service
  const run = Effect.fnUntraced(function* (args: string[]) {
    const result = yield* git.run(args, { cwd: instance.directory })
    if (result.exitCode !== 0) throw new Error(result.stderr.toString("utf8"))
    return result.text().trim()
  })
  const write = (file: string, content: string) =>
    Effect.promise(() => Bun.write(path.join(instance.directory, file), content))
  const publish = (file: string) =>
    events.publish(Watcher.Event.Updated, { file: path.join(instance.directory, file), event: "change" })
  yield* run(["branch", "-M", "main"])
  yield* run(["config", "init.defaultBranch", "main"])
  yield* write("base.txt", "base\n")
  yield* run(["add", "base.txt"])
  yield* run(["commit", "--no-gpg-sign", "-m", "base fixture"])
  yield* run(["checkout", "-b", "trunk"])
  yield* write("trunk.txt", "trunk-only\n")
  yield* run(["add", "trunk.txt"])
  yield* run(["commit", "--no-gpg-sign", "-m", "trunk fixture"])
  yield* run(["checkout", "-b", "feature"])
  yield* write("feature.txt", "feature-only\n")
  yield* run(["add", "feature.txt"])
  yield* run(["commit", "--no-gpg-sign", "-m", "feature fixture"])
  const provide = (implementation = git) =>
    Effect.provide(
      LayerNode.compile(Vcs.node, [
        [Git.node, Layer.succeed(Git.Service, implementation)],
        [EventV2Bridge.node, Layer.succeed(EventV2Bridge.Service, events)],
      ]),
    )
  return { directory: instance.directory, git, run, write, publish, provide }
})

for (const source of ["local-config", "remote-head"]) {
  it.instance(
    `refreshes default branch and branch diff after ${source} changes`,
    () =>
      Effect.gen(function* () {
        const test = yield* fixture()
        if (source === "remote-head") {
          yield* test.run(["remote", "add", "origin", path.join(test.directory, "unused-local-remote")])
          yield* test.run(["update-ref", "refs/remotes/origin/main", yield* test.run(["rev-parse", "main"])])
          yield* test.run(["update-ref", "refs/remotes/origin/trunk", yield* test.run(["rev-parse", "trunk"])])
          yield* test.run(["remote", "set-head", "origin", "main"])
        }
        yield* Effect.gen(function* () {
          const vcs = yield* Vcs.Service
          expect(yield* vcs.defaultBranch()).toBe("main")
          expect((yield* vcs.diff("branch")).map((entry) => entry.file)).toEqual(["feature.txt", "trunk.txt"])
          yield* test.run(["checkout", "-b", "sibling"])
          yield* test.publish(".git/HEAD")
          expect(yield* vcs.branch()).toBe("sibling")
          expect(yield* vcs.defaultBranch()).toBe("main")
          if (source === "remote-head") yield* test.run(["remote", "set-head", "origin", "trunk"])
          if (source === "local-config") yield* test.run(["config", "init.defaultBranch", "trunk"])
          yield* test.publish(source === "remote-head" ? ".git/refs/remotes/origin/HEAD" : ".git/config")
          expect(yield* vcs.defaultBranch()).toBe("trunk")
          expect((yield* vcs.diff("branch")).map((entry) => entry.file)).toEqual(["feature.txt"])
          yield* test.run(["checkout", "feature"])
          yield* test.publish(".git/HEAD")
          expect(yield* vcs.branch()).toBe("feature")
          expect(yield* vcs.defaultBranch()).toBe("trunk")
        }).pipe(test.provide())
      }),
    { git: true },
    30_000,
  )
}

it.instance(
  "coalesces lazy refreshes and ignores ordinary files and Git object, index and lock churn",
  () =>
    Effect.gen(function* () {
      const test = yield* fixture()
      const calls = { defaults: 0, repositories: 0 }
      yield* Effect.gen(function* () {
        const vcs = yield* Vcs.Service
        expect(yield* vcs.defaultBranch()).toBe("main")
        for (const file of [
          "config",
          "HEAD",
          "src/refs/heads/main",
          ".git/objects/aa/object",
          ".git/logs/HEAD",
          ".git/index",
          ".git/config.lock",
          ".git/refs/heads/trunk.lock",
        ]) {
          yield* test.publish(file)
          expect(yield* vcs.defaultBranch()).toBe("main")
        }
        expect(calls.defaults).toBe(1)
        yield* test.run(["config", "init.defaultBranch", "trunk"])
        for (let index = 0; index < 10; index++) yield* test.publish(".git/config")
        expect(calls.defaults).toBe(1)
        expect(yield* vcs.diff("git")).toEqual([])
        expect(calls.defaults).toBe(1)
        expect(
          yield* Effect.all(
            Array.from({ length: 8 }, () => vcs.defaultBranch()),
            { concurrency: "unbounded" },
          ),
        ).toEqual(Array.from({ length: 8 }, () => "trunk"))
        expect(calls.defaults).toBe(2)
        expect((yield* vcs.diff("branch")).map((entry) => entry.file)).toEqual(["feature.txt"])
        expect(calls.defaults).toBe(2)
        expect(calls.repositories).toBe(1)
      }).pipe(
        test.provide({
          ...test.git,
          repository: (cwd) =>
            Effect.suspend(() => {
              calls.repositories++
              return test.git.repository(cwd)
            }),
          defaultBranch: (cwd) =>
            Effect.suspend(() => {
              calls.defaults++
              return test.git.defaultBranch(cwd)
            }),
        }),
      )
    }),
  { git: true },
  30_000,
)

const native = Watcher.hasNativeBinding() && !process.env.CI ? describe : describe.skip

native("default branch through the real native Git watcher", () => {
  for (const linked of [false, true]) {
    it.instance(
      `observes independent config and origin HEAD updates${linked ? " from a linked worktree common directory" : ""}`,
      () =>
        Effect.gen(function* () {
          const test = yield* fixture()
          yield* test.run(["remote", "add", "origin", path.join(test.directory, "unused-local-remote")])
          yield* test.run(["update-ref", "refs/remotes/origin/main", yield* test.run(["rev-parse", "main"])])
          yield* test.run(["update-ref", "refs/remotes/origin/trunk", yield* test.run(["rev-parse", "trunk"])])
          const directory = linked ? path.join(test.directory, "linked") : test.directory
          if (linked) yield* test.run(["worktree", "add", "-b", "linked", directory, "feature"])
          const calls = { defaults: 0 }
          yield* withWatcher(
            directory,
            Effect.gen(function* () {
              const vcs = yield* Vcs.Service
              const config = path.join(test.directory, ".git", "config")
              yield* changed(config, test.run(["config", "stodex.watcherReady", "true"]), true)
              expect(yield* vcs.defaultBranch()).toBe("main")
              yield* changed(config, test.run(["config", "init.defaultBranch", "trunk"]))
              expect(yield* vcs.defaultBranch()).toBe("trunk")
              expect((yield* vcs.diff("branch")).map((entry) => entry.file)).toEqual(["feature.txt"])
              const remote = path.join(test.directory, ".git", "refs", "remotes", "origin", "HEAD")
              yield* changed(remote, test.run(["remote", "set-head", "origin", "main"]))
              expect(yield* vcs.defaultBranch()).toBe("main")
              yield* changed(remote, test.run(["remote", "set-head", "origin", "trunk"]))
              expect(yield* vcs.defaultBranch()).toBe("trunk")
              expect((yield* vcs.diff("branch")).map((entry) => entry.file)).toEqual(["feature.txt"])

              const count = calls.defaults
              for (const name of ["normal.txt", "config", "HEAD"]) {
                const file = path.join(directory, name)
                yield* changed(
                  file,
                  Effect.promise(() => Bun.write(file, "ordinary workspace content\n")),
                  true,
                )
                expect(yield* vcs.defaultBranch()).toBe("trunk")
              }
              expect(calls.defaults).toBe(count)
              if (linked) {
                yield* changed(remote, test.run(["remote", "set-head", "origin", "-d"]))
                yield* changed(config, test.run(["config", "extensions.worktreeConfig", "true"]))
                const repository = yield* test.git.repository(directory)
                if (!repository) throw new Error("Missing linked repository")
                yield* changed(
                  path.join(repository.gitDirectory, "config.worktree"),
                  test.run(["-C", directory, "config", "--worktree", "init.defaultBranch", "main"]),
                )
                expect(yield* vcs.defaultBranch()).toBe("main")
              }
            }).pipe(
              test.provide({
                ...test.git,
                defaultBranch: (cwd) =>
                  Effect.suspend(() => {
                    calls.defaults++
                    return test.git.defaultBranch(cwd)
                  }),
              }),
              provideInstance(directory),
            ),
          )
        }),
      { git: true },
      45_000,
    )
  }

  it.instance(
    "observes configured branch creation, deletion and packed-only ref removal",
    () =>
      Effect.gen(function* () {
        const test = yield* fixture()
        yield* test.run(["config", "init.defaultBranch", "future/nested"])
        yield* withWatcher(
          test.directory,
          Effect.gen(function* () {
            const vcs = yield* Vcs.Service
            const config = path.join(test.directory, ".git", "config")
            yield* changed(config, test.run(["config", "stodex.watcherReady", "true"]), true)
            expect(yield* vcs.defaultBranch()).toBe("main")
            const ref = path.join(test.directory, ".git", "refs", "heads", "future", "nested")
            yield* changed(ref, test.run(["branch", "future/nested", "trunk"]))
            expect(yield* vcs.defaultBranch()).toBe("future/nested")
            expect((yield* vcs.diff("branch")).map((entry) => entry.file)).toEqual(["feature.txt"])
            yield* changed(ref, test.run(["branch", "-D", "future/nested"]))
            expect(yield* vcs.defaultBranch()).toBe("main")
            yield* changed(ref, test.run(["branch", "future/nested", "trunk"]))
            expect(yield* vcs.defaultBranch()).toBe("future/nested")
            const packed = path.join(test.directory, ".git", "packed-refs")
            yield* changed(packed, test.run(["pack-refs", "--all", "--prune"]))
            expect(yield* Effect.promise(() => Bun.file(ref).exists())).toBe(false)
            expect(yield* vcs.defaultBranch()).toBe("future/nested")
            yield* changed(packed, test.run(["branch", "-D", "future/nested"]))
            expect(yield* vcs.defaultBranch()).toBe("main")
            expect((yield* vcs.diff("branch")).map((entry) => entry.file)).toEqual(["feature.txt", "trunk.txt"])
          }).pipe(test.provide()),
        )
      }),
    { git: true },
    45_000,
  )

  it.instance(
    "matches native metadata paths when the Git directory is a symlink or Windows junction",
    () =>
      Effect.gen(function* () {
        const test = yield* fixture()
        const actual = path.join(test.directory, "metadata")
        const link = path.join(test.directory, ".git")
        yield* Effect.promise(() => fs.rename(link, actual))
        yield* Effect.promise(() => fs.symlink(actual, link, process.platform === "win32" ? "junction" : "dir"))
        yield* withWatcher(
          test.directory,
          Effect.gen(function* () {
            const vcs = yield* Vcs.Service
            const config = path.join(actual, "config")
            yield* changed(config, test.run(["config", "stodex.watcherReady", "true"]), true)
            expect(yield* vcs.defaultBranch()).toBe("main")
            yield* changed(config, test.run(["config", "init.defaultBranch", "trunk"]))
            expect(yield* vcs.defaultBranch()).toBe("trunk")
            yield* changed(path.join(actual, "HEAD"), test.run(["checkout", "-b", "junction"]))
            expect(yield* vcs.branch()).toBe("junction")
          }).pipe(test.provide()),
        )
      }),
    { git: true },
    45_000,
  )
})

it.instance(
  "does not deliver or retain an old default when another metadata event arrives during refresh",
  () =>
    Effect.gen(function* () {
      const test = yield* fixture()
      const entered = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      const calls = { defaults: 0 }
      yield* Effect.gen(function* () {
        const vcs = yield* Vcs.Service
        expect(yield* vcs.defaultBranch()).toBe("main")
        yield* test.run(["config", "init.defaultBranch", "trunk"])
        yield* test.publish(".git/config")
        const pending = yield* vcs.defaultBranch().pipe(Effect.forkScoped)
        yield* awaitWithTimeout(Deferred.await(entered), "default branch refresh never started", "5 seconds")
        yield* test.run(["config", "init.defaultBranch", "main"])
        yield* test.publish(".git/config")
        expect(
          yield* awaitWithTimeout(vcs.defaultBranch(), "new cache generation is blocked by the old one", "5 seconds"),
        ).toBe("main")
        yield* Deferred.succeed(release, undefined)
        expect(yield* awaitWithTimeout(Fiber.join(pending), "old refresh did not converge", "5 seconds")).toBe("main")
        expect(yield* vcs.defaultBranch()).toBe("main")
        expect(calls.defaults).toBe(3)
      }).pipe(
        Effect.ensuring(Deferred.succeed(release, undefined)),
        test.provide({
          ...test.git,
          defaultBranch: (cwd) =>
            Effect.gen(function* () {
              calls.defaults++
              const current = calls.defaults
              const result = yield* test.git.defaultBranch(cwd)
              if (current === 2) {
                yield* Deferred.succeed(entered, undefined)
                yield* Deferred.await(release)
              }
              return result
            }),
        }),
      )
    }),
  { git: true },
  30_000,
)
