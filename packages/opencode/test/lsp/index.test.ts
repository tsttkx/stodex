import { describe, expect, spyOn } from "bun:test"
import path from "path"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { Deferred, Effect, Fiber, Layer, Scope } from "effect"
import { EventV2Bridge } from "@/event-v2-bridge"
import { Config } from "@/config/config"
import { RuntimeFlags } from "@/effect/runtime-flags"
import { LSP } from "@/lsp/lsp"
import * as LSPServer from "@/lsp/server"
import { CrossSpawnSpawner } from "@opencode-ai/core/cross-spawn-spawner"
import { TestInstance } from "../fixture/fixture"
import { awaitWithTimeout, pollWithTimeout, testEffect } from "../lib/effect"
import { disposeInstance } from "@/effect/instance-registry"
import { spawn } from "@/lsp/launch"
import { Process } from "@/util/process"
import { LSPClient } from "@/lsp/client"
import { InstanceState } from "@/effect/instance-state"

const lspLayer = (flags: Parameters<typeof RuntimeFlags.layer>[0] = {}) =>
  LayerNode.compile(LayerNode.group([LSP.node, Config.node, RuntimeFlags.node, EventV2Bridge.node]), [
    [RuntimeFlags.node, RuntimeFlags.layer(flags)],
  ])

const it = testEffect(Layer.mergeAll(lspLayer(), LayerNode.compile(CrossSpawnSpawner.node)))
const experimentalTyIt = testEffect(
  Layer.mergeAll(lspLayer({ experimentalLspTy: true }), LayerNode.compile(CrossSpawnSpawner.node)),
)
const fakeServerPath = path.join(__dirname, "../fixture/lsp/fake-lsp-server.js")
const disabledDownloadIt = testEffect(
  Layer.mergeAll(lspLayer({ disableLspDownload: true }), LayerNode.compile(CrossSpawnSpawner.node)),
)

describe("lsp.spawn", () => {
  it.instance("Swift recognizes directory markers and stops searching at the project boundary", () =>
    Effect.gen(function* () {
      const ctx = yield* InstanceState.context
      const project = path.join(ctx.directory, "project")
      const file = path.join(project, "src", "App.swift")
      yield* Effect.promise(() => Bun.write(file, "import Foundation\n"))
      yield* Effect.promise(() => Bun.write(path.join(ctx.directory, "Outside.xcodeproj", "project.pbxproj"), ""))
      expect(yield* Effect.promise(() => LSPServer.SourceKit.root(file, { ...ctx, directory: project }))).toBe(project)
      expect(yield* Effect.promise(() => LSPServer.SourceKit.root(file, ctx))).toBe(ctx.directory)
      yield* Effect.promise(() => Bun.write(path.join(project, "App.xcworkspace", "contents.xcworkspacedata"), ""))
      expect(yield* Effect.promise(() => LSPServer.SourceKit.root(file, ctx))).toBe(project)
      yield* Effect.promise(() => Bun.write(path.join(project, "src", "Package.swift"), ""))
      expect(yield* Effect.promise(() => LSPServer.SourceKit.root(file, ctx))).toBe(path.dirname(file))
    }),
  )

  it.instance("Nix roots honor a local flake and never use the non-git sentinel", () =>
    Effect.gen(function* () {
      const ctx = yield* InstanceState.context
      const file = path.join(ctx.directory, "nested", "default.nix")
      yield* Effect.promise(() => Bun.write(file, "{}"))
      expect(yield* Effect.promise(() => LSPServer.Nixd.root(file, { ...ctx, worktree: "/" }))).toBe(ctx.directory)
      const worktree = path.dirname(ctx.directory)
      expect(yield* Effect.promise(() => LSPServer.Nixd.root(file, { ...ctx, worktree }))).toBe(worktree)
      yield* Effect.promise(() => Bun.write(path.join(ctx.directory, "flake.nix"), "{}"))
      expect(yield* Effect.promise(() => LSPServer.Nixd.root(file, { ...ctx, worktree }))).toBe(ctx.directory)
      yield* Effect.promise(() => Bun.write(path.join(ctx.directory, "nested", "flake.nix"), "{}"))
      expect(yield* Effect.promise(() => LSPServer.Nixd.root(file, { ...ctx, worktree }))).toBe(path.dirname(file))
    }),
  )

  for (const [server, marker, name] of [
    [LSPServer.CSharp, "App.csproj", "App.cs"],
    [LSPServer.Razor, "App.slnx", "App.razor"],
    [LSPServer.FSharp, "App.fsproj", "App.fs"],
    [LSPServer.TerraformLS, "main.tf", "variables.tfvars"],
    [LSPServer.HLS, "app.cabal", "Main.hs"],
  ] as const) {
    it.instance(`${server.id} finds named project markers in the nearest directory`, () =>
      Effect.gen(function* () {
        const ctx = yield* InstanceState.context
        const project = path.join(ctx.directory, "project")
        const file = path.join(project, "src", name)
        yield* Effect.promise(() => Bun.write(file, "fixture\n"))
        expect(yield* Effect.promise(() => server.root(file, ctx))).toBe(ctx.directory)
        yield* Effect.promise(() => Bun.write(path.join(ctx.directory, marker), ""))
        yield* Effect.promise(() => Bun.write(path.join(project, marker), ""))
        expect(yield* Effect.promise(() => server.root(file, ctx))).toBe(project)
      }),
    )
  }

  it.instance(
    "matches Dockerfile by basename and opens the configured language server",
    () =>
      Effect.gen(function* () {
        const ctx = yield* TestInstance
        const lsp = yield* LSP.Service
        const file = path.join(ctx.directory, "nested", "Dockerfile")
        yield* Effect.promise(() => Bun.write(file, "FROM scratch\n"))
        expect(yield* lsp.hasClients(file)).toBe(true)
        yield* lsp.touchFile(file)
        expect((yield* lsp.status()).map((client) => client.id)).toEqual(["dockerfile"])
      }),
    { config: { lsp: { dockerfile: { command: [process.execPath, fakeServerPath] } } } },
  )

  for (const stage of ["spawn", "initialize"] as const) {
    it.instance(
      `disposal stops a language server whose ${stage} is still pending`,
      () =>
        Effect.gen(function* () {
          const ctx = yield* TestInstance
          const scope = yield* Scope.Scope
          const lsp = yield* LSP.Service
          const file = path.join(ctx.directory, "pending.ts")
          yield* Effect.promise(() => Bun.write(file, "const value = 1\n"))
          const entered = Promise.withResolvers<void>()
          const release = Promise.withResolvers<void>()
          const proc = spawn(process.execPath, [fakeServerPath])
          const spy = spyOn(LSPServer.Typescript, "spawn").mockImplementation(async () => {
            if (stage === "spawn") {
              entered.resolve()
              await release.promise
            }
            return { process: proc }
          })
          const create = LSPClient.create
          const clientSpy = spyOn(LSPClient, "create").mockImplementation(async (input) => {
            const client = await create(input)
            if (stage === "initialize") {
              entered.resolve()
              await release.promise
            }
            return client
          })
          try {
            const pending = yield* lsp.touchFile(file).pipe(Effect.forkIn(scope))
            yield* Effect.promise(() => entered.promise)
            yield* Effect.promise(() => disposeInstance(ctx.directory))
            release.resolve()
            yield* Fiber.join(pending)
            yield* pollWithTimeout(
              Effect.sync(() => (proc.exitCode !== null || proc.signalCode !== null ? true : undefined)),
              "disposed language server did not exit",
            )
            expect(proc.exitCode !== null || proc.signalCode !== null).toBe(true)
          } finally {
            release.resolve()
            spy.mockRestore()
            clientSpy.mockRestore()
            yield* Effect.promise(() => Process.stop(proc))
          }
        }),
      { config: { lsp: true } },
    )
  }

  it.instance("gopls uses the nearest module when no go.work exists and prefers a real workspace", () =>
    Effect.gen(function* () {
      const ctx = yield* InstanceState.context
      const file = path.join(ctx.directory, "nested", "src", "main.go")
      yield* Effect.promise(() => Bun.write(file, "package main\n"))
      expect(yield* Effect.promise(() => LSPServer.Gopls.root(file, ctx))).toBe(ctx.directory)
      yield* Effect.promise(() => Bun.write(path.join(ctx.directory, "nested", "go.mod"), "module example\n"))
      expect(yield* Effect.promise(() => LSPServer.Gopls.root(file, ctx))).toBe(path.join(ctx.directory, "nested"))
      yield* Effect.promise(() => Bun.write(path.join(ctx.directory, "go.work"), "use ./nested\n"))
      expect(yield* Effect.promise(() => LSPServer.Gopls.root(file, ctx))).toBe(ctx.directory)
    }),
  )

  it.instance("Kotlin root checks settings, wrapper, build and Maven without premature fallback", () =>
    Effect.gen(function* () {
      const ctx = yield* InstanceState.context
      const project = path.join(ctx.directory, "project")
      const module = path.join(project, "module")
      const file = path.join(module, "src", "App.kt")
      yield* Effect.promise(() => Bun.write(file, "class App\n"))
      expect(yield* Effect.promise(() => LSPServer.KotlinLS.root(file, ctx))).toBe(ctx.directory)
      yield* Effect.promise(() => Bun.write(path.join(module, "pom.xml"), "<project/>"))
      expect(yield* Effect.promise(() => LSPServer.KotlinLS.root(file, ctx))).toBe(module)
      yield* Effect.promise(() => Bun.write(path.join(project, "build.gradle.kts"), ""))
      expect(yield* Effect.promise(() => LSPServer.KotlinLS.root(file, ctx))).toBe(project)
      yield* Effect.promise(() => Bun.write(path.join(ctx.directory, "gradlew"), ""))
      expect(yield* Effect.promise(() => LSPServer.KotlinLS.root(file, ctx))).toBe(ctx.directory)
      yield* Effect.promise(() => Bun.write(path.join(project, "settings.gradle.kts"), ""))
      expect(yield* Effect.promise(() => LSPServer.KotlinLS.root(file, ctx))).toBe(project)
    }),
  )

  it.instance(
    "does not spawn builtin LSP for files outside instance",
    () =>
      LSP.Service.use((lsp) =>
        Effect.gen(function* () {
          const dir = (yield* TestInstance).directory
          const spy = spyOn(LSPServer.Typescript, "spawn").mockResolvedValue(undefined)

          try {
            yield* lsp.touchFile(path.join(dir, "..", "outside.ts"))
            yield* lsp.hover({
              file: path.join(dir, "..", "hover.ts"),
              line: 0,
              character: 0,
            })
            expect(spy).toHaveBeenCalledTimes(0)
          } finally {
            spy.mockRestore()
          }
        }),
      ),
    { config: { lsp: true } },
  )

  it.instance("does not spawn builtin LSP for files inside instance when LSP is unset", () =>
    LSP.Service.use((lsp) =>
      Effect.gen(function* () {
        const dir = (yield* TestInstance).directory
        const spy = spyOn(LSPServer.Typescript, "spawn").mockResolvedValue(undefined)

        try {
          yield* lsp.hover({
            file: path.join(dir, "src", "inside.ts"),
            line: 0,
            character: 0,
          })
          expect(spy).toHaveBeenCalledTimes(0)
        } finally {
          spy.mockRestore()
        }
      }),
    ),
  )

  it.instance(
    "would spawn builtin LSP for files inside instance when lsp is true",
    () =>
      LSP.Service.use((lsp) =>
        Effect.gen(function* () {
          const dir = (yield* TestInstance).directory
          const spy = spyOn(LSPServer.Typescript, "spawn").mockResolvedValue(undefined)

          try {
            yield* lsp.hover({
              file: path.join(dir, "src", "inside.ts"),
              line: 0,
              character: 0,
            })
            expect(spy).toHaveBeenCalledTimes(1)
          } finally {
            spy.mockRestore()
          }
        }),
      ),
    { config: { lsp: true } },
  )

  it.instance(
    "publishes lsp.updated after custom LSP initialization",
    () =>
      Effect.gen(function* () {
        const dir = (yield* TestInstance).directory
        const lsp = yield* LSP.Service
        const updated = yield* Deferred.make<void>()
        const events = yield* EventV2Bridge.Service
        const unsubscribe = yield* events.listen((event) => {
          if (event.type === LSP.Event.Updated.type) Deferred.doneUnsafe(updated, Effect.void)
          return Effect.void
        })
        yield* Effect.addFinalizer(() => unsubscribe)

        const file = path.join(dir, "sample.repro")
        yield* Effect.promise(() => Bun.write(file, "sample\n"))
        yield* lsp.touchFile(file)
        yield* awaitWithTimeout(Deferred.await(updated), "lsp.updated event was not published")
      }),
    {
      config: {
        lsp: {
          fake: {
            command: [process.execPath, fakeServerPath],
            extensions: [".repro"],
          },
        },
      },
    },
  )

  it.instance(
    "would spawn builtin LSP for files inside instance when config object is provided",
    () =>
      LSP.Service.use((lsp) =>
        Effect.gen(function* () {
          const dir = (yield* TestInstance).directory
          const spy = spyOn(LSPServer.Typescript, "spawn").mockResolvedValue(undefined)

          try {
            yield* lsp.hover({
              file: path.join(dir, "src", "inside.ts"),
              line: 0,
              character: 0,
            })
            expect(spy).toHaveBeenCalledTimes(1)
          } finally {
            spy.mockRestore()
          }
        }),
      ),
    {
      config: {
        lsp: {
          eslint: { disabled: true },
        },
      },
    },
  )

  it.instance(
    "uses pyright instead of ty by default",
    () =>
      LSP.Service.use((lsp) =>
        Effect.gen(function* () {
          const dir = (yield* TestInstance).directory
          const ty = spyOn(LSPServer.Ty, "spawn").mockResolvedValue(undefined)
          const pyright = spyOn(LSPServer.Pyright, "spawn").mockResolvedValue(undefined)

          try {
            yield* lsp.hover({
              file: path.join(dir, "src", "inside.py"),
              line: 0,
              character: 0,
            })
            expect(ty).toHaveBeenCalledTimes(0)
            expect(pyright).toHaveBeenCalledTimes(1)
          } finally {
            ty.mockRestore()
            pyright.mockRestore()
          }
        }),
      ),
    { config: { lsp: true } },
  )

  experimentalTyIt.instance(
    "uses ty instead of pyright when experimentalLspTy is enabled",
    () =>
      LSP.Service.use((lsp) =>
        Effect.gen(function* () {
          const dir = (yield* TestInstance).directory
          const ty = spyOn(LSPServer.Ty, "spawn").mockResolvedValue(undefined)
          const pyright = spyOn(LSPServer.Pyright, "spawn").mockResolvedValue(undefined)

          try {
            yield* lsp.hover({
              file: path.join(dir, "src", "inside.py"),
              line: 0,
              character: 0,
            })
            expect(ty).toHaveBeenCalledTimes(1)
            expect(pyright).toHaveBeenCalledTimes(0)
          } finally {
            ty.mockRestore()
            pyright.mockRestore()
          }
        }),
      ),
    { config: { lsp: true } },
  )

  disabledDownloadIt.instance(
    "passes disableLspDownload to builtin LSP spawn",
    () =>
      LSP.Service.use((lsp) =>
        Effect.gen(function* () {
          const dir = (yield* TestInstance).directory
          const pyright = spyOn(LSPServer.Pyright, "spawn").mockResolvedValue(undefined)

          try {
            yield* lsp.hover({
              file: path.join(dir, "src", "inside.py"),
              line: 0,
              character: 0,
            })
            expect(pyright).toHaveBeenCalledTimes(1)
            expect(pyright.mock.calls[0]?.[2]).toMatchObject({ disableLspDownload: true })
          } finally {
            pyright.mockRestore()
          }
        }),
      ),
    { config: { lsp: true } },
  )
})
