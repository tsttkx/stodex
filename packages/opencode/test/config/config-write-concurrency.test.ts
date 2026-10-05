import { expect } from "bun:test"
import path from "node:path"
import { Deferred, Effect, Fiber, Layer } from "effect"
import { HttpClient } from "effect/unstable/http"
import { Config } from "../../src/config/config"
import { ConfigParse } from "../../src/config/parse"
import { FSUtil } from "@opencode-ai/core/fs-util"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { httpClient } from "@opencode-ai/core/effect/app-node-platform"
import { CrossSpawnSpawner } from "@opencode-ai/core/cross-spawn-spawner"
import { Npm } from "@opencode-ai/core/npm"
import { Account } from "../../src/account/account"
import { Auth } from "../../src/auth"
import { Env } from "../../src/env"
import { AccountTest } from "../fake/account"
import { AuthTest } from "../fake/auth"
import { NpmTest } from "../fake/npm"
import { TestInstance, withTmpdirInstance } from "../fixture/fixture"
import { testEffect } from "../lib/effect"
import { AppNodeBuilder } from "@opencode-ai/core/effect/app-node-builder"
import { Location } from "@opencode-ai/core/location"
import { AbsolutePath } from "@opencode-ai/core/schema"
import { location } from "../../../core/test/fixture/location"

const it = testEffect(LayerNode.compile(FSUtil.node))

for (const change of ["model", "custom schema", "removed file", "malformed file"] as const) {
  it.live(`schema normalization preserves a concurrent ${change}`, () =>
    Effect.gen(function* () {
      const fs = yield* FSUtil.Service
      const observed = yield* Deferred.make<void>()
      const resume = yield* Deferred.make<void>()
      const captured = new Set<string>()
      yield* Effect.addFinalizer(() => Deferred.succeed(resume, undefined))
      yield* Effect.gen(function* () {
        const instance = yield* TestInstance
        const file = path.join(instance.directory, ".stodex", "stodex.jsonc")
        yield* fs.writeWithDirs(
          file,
          '{\n // preserve comment\n "$schema": "https://opencode.ai/config.json",\n "model": "old/model"\n}',
        )
        yield* Effect.gen(function* () {
          const config = yield* Config.Service
          const loading = yield* config.getPermissionSource("localSettings").pipe(Effect.forkScoped)
          yield* Deferred.await(observed)
          if (change === "model") yield* config.update({ model: "new/model" })
          if (change === "custom schema")
            yield* config.update({ $schema: "https://example.test/custom.json", model: "new/model" })
          if (change === "removed file") yield* fs.remove(file)
          if (change === "malformed file")
            yield* fs.writeFileString(file, '{"$schema":"https://opencode.ai/config.json", invalid')
          const updated = yield* fs.readFileStringSafe(file)
          yield* Deferred.succeed(resume, undefined)
          yield* Fiber.join(loading)
          const saved = yield* fs.readFileStringSafe(file)
          if (change !== "model") {
            expect(saved).toBe(updated)
            return
          }
          expect(saved).toBeDefined()
          expect(ConfigParse.jsonc(saved!, file)).toMatchObject({ model: "new/model" })
          expect(saved).toContain("// preserve comment")
          expect(saved).not.toContain("https://opencode.ai/config.json")
        }).pipe(
          Effect.provide(
            LayerNode.compile(LayerNode.group([Config.node, Env.node, CrossSpawnSpawner.node]), [
              [
                FSUtil.node,
                Layer.succeed(
                  FSUtil.Service,
                  FSUtil.Service.of({
                    ...fs,
                    readFileStringSafe: (target) =>
                      fs.readFileStringSafe(target).pipe(
                        Effect.tap(() => {
                          if (target !== file || captured.has(target)) return Effect.void
                          captured.add(target)
                          return Deferred.succeed(observed, undefined).pipe(Effect.andThen(Deferred.await(resume)))
                        }),
                      ),
                  }),
                ),
              ],
              [Auth.node, AuthTest.empty],
              [Account.node, AccountTest.empty],
              [Npm.node, NpmTest.noop],
              [
                httpClient,
                Layer.succeed(
                  HttpClient.HttpClient,
                  HttpClient.make((request) => Effect.die(`Unexpected HTTP ${request.url}`)),
                ),
              ],
            ]),
          ),
        )
      }).pipe(withTmpdirInstance())
    }),
  )
}

it.live("Core permission persistence preserves a concurrent legacy model update", () =>
  Effect.gen(function* () {
    const fs = yield* FSUtil.Service
    const observed = yield* Deferred.make<void>()
    const resume = yield* Deferred.make<void>()
    const competing = yield* Deferred.make<void>()
    const state = { file: "", enabled: false, captured: false }
    // Hold Core's completed read. The real legacy writer either finishes (before
    // the fix) or encounters the shared lock; either event lets Core continue.
    const gatedFS = Layer.succeed(
      FSUtil.Service,
      FSUtil.Service.of({
        ...fs,
        readFileStringSafe: (target) =>
          fs.readFileStringSafe(target).pipe(
            Effect.tap(() => {
              if (target !== state.file || !state.enabled || state.captured) return Effect.void
              state.captured = true
              return Deferred.succeed(observed, undefined).pipe(Effect.andThen(Deferred.await(resume)))
            }),
          ),
        writeWithDirs: (target, content, mode) =>
          fs
            .writeWithDirs(target, content, mode)
            .pipe(
              Effect.tap(() =>
                target === state.file && state.captured ? Deferred.succeed(competing, undefined) : Effect.void,
              ),
            ),
        makeDirectory: (target, options) =>
          fs
            .makeDirectory(target, options)
            .pipe(
              Effect.tapError((error) =>
                state.captured && target.endsWith(".lock") && error.reason._tag === "AlreadyExists"
                  ? Deferred.succeed(competing, undefined)
                  : Effect.void,
              ),
            ),
      }),
    )
    yield* Effect.addFinalizer(() => Deferred.succeed(resume, undefined))
    yield* Effect.gen(function* () {
      const instance = yield* TestInstance
      const file = path.join(instance.directory, ".stodex", "stodex.jsonc")
      state.file = file
      yield* fs.writeWithDirs(
        file,
        '{\n // preserve comment\n "model": "old/model",\n "permission": {"read": "allow"}\n}',
      )
      const legacy = yield* Config.Service
      yield* Effect.gen(function* () {
        const { Config } = yield* Effect.promise(() => import("@opencode-ai/core/config"))
        yield* Effect.gen(function* () {
          const config = yield* Config.Service
          state.enabled = true
          const writing = yield* config.updatePermissionSource!({
            source: "localSettings",
            settings: { permission: { read: "deny" } },
          }).pipe(Effect.forkScoped)
          yield* Deferred.await(observed)
          const updating = yield* legacy.update({ model: "new/model" }).pipe(Effect.forkScoped)
          yield* Deferred.await(competing)
          yield* Deferred.succeed(resume, undefined)
          yield* Fiber.join(writing)
          yield* Fiber.join(updating)
          const saved = yield* fs.readFileString(file)
          expect(ConfigParse.jsonc(saved, file)).toMatchObject({ model: "new/model", permission: { read: "deny" } })
          expect(saved).toContain("// preserve comment")
        }).pipe(
          Effect.provide(
            AppNodeBuilder.build(Config.node, [
              [
                Location.node,
                Layer.succeed(
                  Location.Service,
                  Location.Service.of(location({ directory: AbsolutePath.make(instance.directory) })),
                ),
              ],
              [FSUtil.node, gatedFS],
            ]),
          ),
        )
      })
    }).pipe(
      withTmpdirInstance(),
      Effect.provide(
        LayerNode.compile(LayerNode.group([Config.node, Env.node, CrossSpawnSpawner.node]), [
          [FSUtil.node, gatedFS],
          [Auth.node, AuthTest.empty],
          [Account.node, AccountTest.empty],
          [Npm.node, NpmTest.noop],
          [
            httpClient,
            Layer.succeed(
              HttpClient.HttpClient,
              HttpClient.make((request) => Effect.die(`Unexpected HTTP ${request.url}`)),
            ),
          ],
        ]),
      ),
    )
  }),
)
