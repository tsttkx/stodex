import { describe, expect } from "bun:test"
import path from "node:path"
import { ConfigProvider, Deferred, Effect, Layer, Schedule } from "effect"
import { Config } from "@opencode-ai/core/config"
import { ConfigHook } from "@opencode-ai/core/config/hook"
import { AppNodeBuilder } from "@opencode-ai/core/effect/app-node-builder"
import { EventV2 } from "@opencode-ai/core/event"
import { FSUtil } from "@opencode-ai/core/fs-util"
import { Watcher } from "@opencode-ai/core/filesystem/watcher"
import { Hook } from "@opencode-ai/core/hook"
import { Location } from "@opencode-ai/core/location"
import { AbsolutePath } from "@opencode-ai/core/schema"
import { SessionV2 } from "@opencode-ai/core/session"
import { SessionEnvironment } from "@opencode-ai/core/session/environment"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { location } from "../fixture/location"
import { tmpdir } from "../fixture/tmpdir"
import { testEffect } from "../lib/effect"

const describeWatcher = Watcher.hasNativeBinding() && !process.env.CI ? describe : describe.skip
const it = testEffect(AppNodeBuilder.build(LayerNode.group([FSUtil.node, EventV2.node])))

describeWatcher("Watcher CwdChanged", () => {
  it.live("runs Claude's environment-hook order and rebases FileChanged paths", () =>
    Effect.acquireUseRelease(
      Effect.promise(() => tmpdir()),
      (tmp) => {
        const oldCwd = tmp.path
        const newCwd = path.join(tmp.path, "nested")
        const otherCwd = path.join(tmp.path, "other")
        const sessionID = SessionV2.ID.make("ses_watcher_cwd")
        const otherSessionID = SessionV2.ID.make("ses_watcher_cwd_other")
        const order: string[] = []
        const files: Array<{ readonly sessionID: SessionV2.ID; readonly filePath: string }> = []
        return Effect.gen(function* () {
          const fs = yield* FSUtil.Service
          yield* fs.makeDirectory(newCwd)
          yield* fs.makeDirectory(otherCwd)
          const staticChanged = yield* Deferred.make<void>()
          const dynamicChanged = yield* Deferred.make<void>()
          const otherStaticChanged = yield* Deferred.make<void>()
          const otherDynamicChanged = yield* Deferred.make<void>()
          const seeded = yield* Deferred.make<void>()
          const cleared = yield* Deferred.make<void>()
          const state = { clear: false }
          const config = Layer.succeed(
            Config.Service,
            Config.Service.of({
              entries: () =>
                Effect.succeed([
                  new Config.Document({
                    type: "document",
                    info: new Config.Info({
                      hooks: new ConfigHook.Info({
                        CwdChanged: [
                          new ConfigHook.Matcher({
                            hooks: [new ConfigHook.Command({ type: "command", command: "cwd" })],
                          }),
                        ],
                        FileChanged: [
                          new ConfigHook.Matcher({
                            matcher: "watched.txt",
                            hooks: [new ConfigHook.Command({ type: "command", command: "file" })],
                          }),
                        ],
                      }),
                    }),
                  }),
                ]),
            }),
          )
          const hooks = Layer.mock(Hook.Service, {
            hasStop: false,
            cwdChanged: (input) =>
              Effect.sync(() => order.push(`hook:${input.oldCwd}->${input.newCwd}`)).pipe(
                Effect.as({
                  executions: [{ command: "cwd", outcome: "success" as const, stdout: "", stderr: "", exitCode: 0, durationMs: 0 }],
                  watchPaths: [path.join(input.newCwd, "dynamic.txt")],
                  systemMessages: [],
                }),
              ),
            fileChanged: (input) => {
              if (state.clear && input.sessionID === sessionID && path.basename(input.filePath) === "watched.txt")
                return Effect.sync(() => files.push({ sessionID: input.sessionID, filePath: input.filePath })).pipe(
                  Effect.andThen(Deferred.succeed(cleared, undefined)), Effect.as({
                  executions: [{ command: "clear", outcome: "success" as const, stdout: "", stderr: "", exitCode: 0, durationMs: 0, watchPaths: [] }],
                  watchPaths: [], systemMessages: [],
                }))
              return Effect.sync(() => {
                files.push({ sessionID: input.sessionID, filePath: input.filePath })
              }).pipe(
                Effect.andThen(
                  path.basename(input.filePath) === "seed.txt"
                    ? Deferred.succeed(seeded, undefined)
                    : input.sessionID === otherSessionID
                    ? path.basename(input.filePath) === "watched.txt"
                      ? Deferred.succeed(otherStaticChanged, undefined)
                      : Deferred.succeed(otherDynamicChanged, undefined)
                    : path.basename(input.filePath) === "watched.txt"
                      ? Deferred.succeed(staticChanged, undefined)
                      : Deferred.succeed(dynamicChanged, undefined),
                ),
                Effect.as({ executions: [], watchPaths: [], systemMessages: [] }),
              )
            },
          })
          const environment = Layer.mock(SessionEnvironment.Service, {
            clearCwdFiles: () => Effect.sync(() => order.push("clear")),
            invalidate: () => Effect.sync(() => order.push("invalidate")),
          })
          const flags = ConfigProvider.layer(
            ConfigProvider.fromUnknown({
              OPENCODE_EXPERIMENTAL_FILEWATCHER: "false",
              OPENCODE_EXPERIMENTAL_DISABLE_FILEWATCHER: "false",
            }),
          )
          const layer = AppNodeBuilder.build(Watcher.node, [
            [Config.node, config],
            [Location.node, Layer.succeed(Location.Service, Location.Service.of(location({ directory: AbsolutePath.make(oldCwd) })))],
            [Hook.node, hooks],
            [SessionEnvironment.node, environment],
          ]).pipe(Layer.provide(flags))

          yield* Watcher.Service.use((watcher) =>
            Effect.gen(function* () {
              const awaitChange = (file: string, deferred: Deferred.Deferred<void>) =>
                Effect.raceFirst(
                  Deferred.await(deferred),
                  Effect.suspend(() => fs.writeFileString(file, `changed-${Math.random()}`)).pipe(
                    Effect.andThen(Effect.sleep("100 millis")),
                    Effect.repeat(Schedule.forever),
                    Effect.andThen(Effect.never),
                  ),
                ).pipe(Effect.timeout("5 seconds"))
              yield* watcher.initialize({ sessionID, cwd: oldCwd })
              const startup = { sessionID, cwd: oldCwd, watchPaths: [path.join(oldCwd, "seed.txt")] }
              yield* watcher.initialize(startup)
              yield* awaitChange(path.join(oldCwd, "seed.txt"), seeded)
              yield* watcher.cwdChanged({ sessionID, oldCwd, newCwd })
              expect(order).toEqual(["clear", `hook:${oldCwd}->${newCwd}`, "invalidate"])
              yield* watcher.cwdChanged({ sessionID: otherSessionID, oldCwd, newCwd: otherCwd })
              expect(order).toEqual([
                "clear",
                `hook:${oldCwd}->${newCwd}`,
                "invalidate",
                "clear",
                `hook:${oldCwd}->${otherCwd}`,
                "invalidate",
              ])

              yield* awaitChange(path.join(newCwd, "dynamic.txt"), dynamicChanged)
              yield* awaitChange(path.join(newCwd, "watched.txt"), staticChanged)
              yield* awaitChange(path.join(otherCwd, "dynamic.txt"), otherDynamicChanged)
              yield* awaitChange(path.join(otherCwd, "watched.txt"), otherStaticChanged)
              expect(files).toContainEqual({ sessionID, filePath: path.join(newCwd, "dynamic.txt") })
              expect(files).toContainEqual({ sessionID, filePath: path.join(newCwd, "watched.txt") })
              expect(files).toContainEqual({
                sessionID: otherSessionID,
                filePath: path.join(otherCwd, "dynamic.txt"),
              })
              expect(files).toContainEqual({
                sessionID: otherSessionID,
                filePath: path.join(otherCwd, "watched.txt"),
              })
              yield* fs.writeFileString(path.join(oldCwd, "watched.txt"), "old")
              yield* Effect.sleep("500 millis")
              expect(files.map((item) => item.filePath)).not.toContain(path.join(oldCwd, "watched.txt"))
              state.clear = true
              yield* awaitChange(path.join(newCwd, "watched.txt"), cleared)
              yield* Effect.sleep("100 millis")
              const previous = files.filter((item) => item.filePath === path.join(newCwd, "dynamic.txt")).length
              const staticCount = files.filter((item) => item.filePath === path.join(newCwd, "watched.txt")).length
              const otherCount = files.filter((item) => item.filePath === path.join(otherCwd, "dynamic.txt")).length
              yield* fs.writeFileString(path.join(newCwd, "dynamic.txt"), "after clearing")
              yield* fs.writeFileString(path.join(newCwd, "watched.txt"), "static after clearing")
              yield* fs.writeFileString(path.join(otherCwd, "dynamic.txt"), "other after clearing")
              yield* Effect.sleep("500 millis")
              expect(files.filter((item) => item.filePath === path.join(newCwd, "dynamic.txt"))).toHaveLength(previous)
              expect(files.filter((item) => item.filePath === path.join(newCwd, "watched.txt")).length).toBeGreaterThan(staticCount)
              expect(files.filter((item) => item.filePath === path.join(otherCwd, "dynamic.txt")).length).toBeGreaterThan(otherCount)
            }),
          ).pipe(Effect.provide(layer))
        })
      },
      (tmp) => Effect.promise(() => tmp[Symbol.asyncDispose]()),
    ),
  )
})

describe("Watcher CwdChanged without native subscriptions", () => {
  it.live("runs Claude's CwdChanged lifecycle when the native watcher is disabled", () =>
    Effect.acquireUseRelease(
      Effect.promise(() => tmpdir()),
      (tmp) => {
        const oldCwd = tmp.path
        const newCwd = path.join(tmp.path, "nested")
        const sessionID = SessionV2.ID.make("ses_watcher_cwd_disabled")
        const order: string[] = []
        return Effect.gen(function* () {
          const fs = yield* FSUtil.Service
          yield* fs.makeDirectory(newCwd)
          const config = Layer.succeed(
            Config.Service,
            Config.Service.of({
              entries: () =>
                Effect.succeed([
                  new Config.Document({
                    type: "document",
                    info: new Config.Info({
                      hooks: new ConfigHook.Info({
                        CwdChanged: [
                          new ConfigHook.Matcher({
                            hooks: [new ConfigHook.Command({ type: "command", command: "cwd" })],
                          }),
                        ],
                      }),
                    }),
                  }),
                ]),
            }),
          )
          const hooks = Layer.mock(Hook.Service, {
            hasStop: false,
            cwdChanged: (input) =>
              Effect.sync(() => order.push(`hook:${input.oldCwd}->${input.newCwd}`)).pipe(
                Effect.as({ executions: [], watchPaths: [], systemMessages: [] }),
              ),
          })
          const environment = Layer.mock(SessionEnvironment.Service, {
            clearCwdFiles: () => Effect.sync(() => order.push("clear")),
            invalidate: () => Effect.sync(() => order.push("invalidate")),
          })
          const flags = ConfigProvider.layer(
            ConfigProvider.fromUnknown({
              OPENCODE_EXPERIMENTAL_FILEWATCHER: "false",
              OPENCODE_EXPERIMENTAL_DISABLE_FILEWATCHER: "true",
            }),
          )
          const layer = AppNodeBuilder.build(Watcher.node, [
            [Config.node, config],
            [
              Location.node,
              Layer.succeed(Location.Service, Location.Service.of(location({ directory: AbsolutePath.make(oldCwd) }))),
            ],
            [Hook.node, hooks],
            [SessionEnvironment.node, environment],
          ]).pipe(Layer.provide(flags))

          yield* Watcher.Service.use((watcher) => watcher.cwdChanged({ sessionID, oldCwd, newCwd })).pipe(
            Effect.provide(layer),
          )
          expect(order).toEqual(["clear", `hook:${oldCwd}->${newCwd}`, "invalidate"])
        })
      },
      (tmp) => Effect.promise(() => tmp[Symbol.asyncDispose]()),
    ),
  )
})
