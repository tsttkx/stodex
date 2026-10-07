import { afterEach, expect } from "bun:test"
import path from "node:path"
import { rm } from "node:fs/promises"
import { pathToFileURL } from "node:url"
import { Effect, Layer, type Config } from "effect"
import { NodeHttpServer, NodeServices } from "@effect/platform-node"
import { HttpRouter, type HttpServer, type HttpServerResponse } from "effect/unstable/http"
import { layerWebSocketConstructorGlobal } from "effect/unstable/socket/Socket"
import { ConfigParse } from "@/config/parse"
import { Global } from "@stodex-ai/core/global"
import { GlobalBus, type GlobalEvent } from "@/bus/global"
import { disposeAllInstances, tmpdirScoped } from "../fixture/fixture"
import { resetDatabase } from "../fixture/db"
import { testEffect } from "../lib/effect"
import { requestInDirectory } from "./httpapi-layer"
import { HttpApiApp } from "@/server/routes/instance/httpapi/server"
import { disposeMiddleware } from "@/server/routes/instance/httpapi/lifecycle"

// Include the production after-response lifecycle; the shared HTTP fixture only
// mounts routes and cannot observe instance invalidation after a config write.
// Router registration captures route-local services. The served request effect
// has precisely asHttpEffect's request/scope requirements; opaque route marker
// types must not escape into the Node server layer through middleware inference.
function testNodeServerFixture(
  effect: Effect.Effect<HttpServerResponse.HttpServerResponse, unknown, unknown>,
): ReturnType<HttpRouter.HttpRouter["asHttpEffect"]> {
  return disposeMiddleware(effect)
}
const servedRoutes: Layer.Layer<never, Config.ConfigError, HttpServer.HttpServer> = HttpRouter.serve(
  HttpApiApp.routes,
  {
    disableListenLog: true,
    disableLogger: true,
    middleware: testNodeServerFixture,
  },
)
const it = testEffect(
  servedRoutes.pipe(
    Layer.provide(layerWebSocketConstructorGlobal),
    Layer.provideMerge(NodeHttpServer.layerTest),
    Layer.provideMerge(NodeServices.layer),
  ),
)
const post = (body: unknown) => ({
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify(body),
})

const isolateGlobalConfig = Effect.gen(function* () {
  // test/preload.ts assigns an isolated XDG_CONFIG_HOME before these imports.
  for (const name of ["stodex.json", "stodex.jsonc", "tui.json", "tui.jsonc"]) {
    const file = path.join(Global.make().config, name)
    const previous = yield* Effect.promise(async () =>
      (await Bun.file(file).exists()) ? Bun.file(file).text() : undefined,
    )
    yield* Effect.addFinalizer(() =>
      Effect.promise(async () => {
        await (previous === undefined ? rm(file, { force: true }) : Bun.write(file, previous))
      }),
    )
    yield* Effect.promise(() => rm(file, { force: true }))
  }
})

afterEach(async () => {
  await disposeAllInstances()
  await resetDatabase()
})

it.live(
  "global plugin installation succeeds before disposal and invalidates every loaded project",
  () =>
    Effect.gen(function* () {
      yield* isolateGlobalConfig
      const directory = yield* tmpdirScoped()
      const second = yield* tmpdirScoped()
      const packageDir = path.join(directory, "fixture-global-plugin")
      yield* Effect.promise(() =>
        Bun.write(
          path.join(packageDir, "package.json"),
          JSON.stringify({ name: "isolated-global-plugin", exports: { "./server": "./index.js" } }),
        ),
      )
      yield* Effect.promise(() =>
        Bun.write(path.join(packageDir, "index.js"), "export const fixture = async () => ({})"),
      )
      for (const target of [directory, second]) {
        yield* Effect.promise(() =>
          Bun.write(path.join(target, "stodex.json"), JSON.stringify({ formatter: false, lsp: false })),
        )
        const response = yield* requestInDirectory("/plugin", target)
        expect(response.status).toBe(200)
        yield* response.text
      }
      const disposed: string[] = []
      const onEvent = (event: GlobalEvent) => {
        if (event.payload.type === "server.instance.disposed" && event.directory) disposed.push(event.directory)
      }
      GlobalBus.on("event", onEvent)
      yield* Effect.addFinalizer(() => Effect.sync(() => GlobalBus.off("event", onEvent)))
      const response = yield* requestInDirectory(
        "/plugin/install",
        directory,
        post({ spec: "./fixture-global-plugin", scope: "global" }),
      )
      expect(response.status).toBe(200)
      const installed = (yield* response.json) as {
        directory: string
        items: { file: string; kind: string; mode: string }[]
      }
      expect(installed).toMatchObject({
        directory: Global.make().config,
        items: [{ mode: "add", kind: "server" }],
      })
      expect([
        path.join(Global.make().config, "stodex.json"),
        path.join(Global.make().config, "stodex.jsonc"),
      ]).toContain(installed.items[0]!.file)
      expect(disposed).toEqual(expect.arrayContaining([directory, second]))
      const refreshed = yield* requestInDirectory("/plugin", second)
      expect(refreshed.status).toBe(200)
      expect(yield* refreshed.json).toMatchObject({
        entries: [
          expect.objectContaining({
            spec: pathToFileURL(packageDir).href,
            scope: "global",
            source: installed.items[0]!.file,
          }),
        ],
      })
    }),
  30_000,
)

it.live(
  "plugin installer resolves relative paths in the selected project and preserves CLI duplicate behavior",
  () =>
    Effect.gen(function* () {
      const directory = yield* tmpdirScoped()
      const packageDir = path.join(directory, "fixture-plugin")
      yield* Effect.promise(() =>
        Bun.write(path.join(directory, "stodex.json"), JSON.stringify({ formatter: false, lsp: false })),
      )
      yield* Effect.promise(() =>
        Bun.write(
          path.join(packageDir, "package.json"),
          JSON.stringify({ name: "web-local-fixture", exports: { "./server": "./index.js", "./tui": "./tui.js" } }),
        ),
      )
      yield* Effect.promise(() =>
        Bun.write(path.join(packageDir, "index.js"), "export const fixture = async () => ({})"),
      )
      yield* Effect.promise(() => Bun.write(path.join(packageDir, "tui.js"), "export const fixture = async () => ({})"))
      const response = yield* requestInDirectory(
        "/plugin/install",
        directory,
        post({ spec: "./fixture-plugin", scope: "project" }),
      )
      expect(response.status).toBe(200)
      expect(yield* response.json).toMatchObject({
        directory: path.join(directory, ".stodex"),
        items: [
          { kind: "server", mode: "add" },
          { kind: "tui", mode: "add" },
        ],
      })
      const spec = pathToFileURL(packageDir).href
      for (const name of ["stodex", "tui"]) {
        const file = path.join(directory, ".stodex", `${name}.json`)
        expect(ConfigParse.jsonc(yield* Effect.promise(() => Bun.file(file).text()), file)).toMatchObject({
          plugin: [spec],
        })
      }
      const duplicate = yield* requestInDirectory(
        "/plugin/install",
        directory,
        post({ spec: "./fixture-plugin", scope: "project" }),
      )
      expect(duplicate.status).toBe(200)
      expect(yield* duplicate.json).toMatchObject({ items: [{ mode: "noop" }, { mode: "noop" }] })
      const listed = yield* requestInDirectory("/plugin", directory)
      expect(listed.status).toBe(200)
      expect(yield* listed.json).toMatchObject({
        entries: expect.arrayContaining([
          expect.objectContaining({
            spec,
            source: path.join(directory, ".stodex", "stodex.json"),
            scope: "project",
            kind: "server",
            editable: true,
          }),
          expect.objectContaining({
            spec,
            source: path.join(directory, ".stodex", "tui.json"),
            scope: "project",
            kind: "tui",
            editable: true,
          }),
        ]),
      })
    }),
  30_000,
)

it.live(
  "uninstall changes only the exact source, retaining tuples, mode, other fields and JSONC comments",
  () =>
    Effect.gen(function* () {
      const directory = yield* tmpdirScoped()
      const plugin = path.join(directory, "safe.js")
      yield* Effect.promise(() => Bun.write(plugin, "export const fixture = async () => ({})"))
      const spec = pathToFileURL(plugin).href
      const root = path.join(directory, "stodex.json")
      const local = path.join(directory, ".stodex", "stodex.jsonc")
      const tui = path.join(directory, ".stodex", "tui.jsonc")
      const before = JSON.stringify({ plugin: [[spec, { retained: true }]], formatter: false, lsp: false })
      yield* Effect.promise(() => Bun.write(root, before))
      yield* Effect.promise(() =>
        Bun.write(
          local,
          `{// retain this comment\n"plugin":[${JSON.stringify(spec)}],"permission_mode":"plan","permission":{"bash":"deny"}}`,
        ),
      )
      yield* Effect.promise(() => Bun.write(tui, JSON.stringify({ plugin: [[spec, { custom: "tui" }]] })))
      const response = yield* requestInDirectory("/plugin/uninstall", directory, post({ spec, source: local }))
      expect(response.status).toBe(200)
      expect(yield* response.json).toEqual({ changed: true })
      expect(yield* Effect.promise(() => Bun.file(root).text())).toBe(before)
      expect(yield* Effect.promise(() => Bun.file(tui).json())).toEqual({ plugin: [[spec, { custom: "tui" }]] })
      const text = yield* Effect.promise(() => Bun.file(local).text())
      expect(text).toContain("// retain this comment")
      expect(ConfigParse.jsonc(text, local)).toEqual({
        plugin: [],
        permission_mode: "plan",
        permission: { bash: "deny" },
      })
    }),
  30_000,
)

it.live(
  "uninstall rejects files outside configured sources and auto-discovered plugins",
  () =>
    Effect.gen(function* () {
      const directory = yield* tmpdirScoped()
      const discovered = path.join(directory, ".stodex", "plugins", "safe.js")
      const arbitrary = path.join(directory, "do-not-change.json")
      yield* Effect.promise(() =>
        Bun.write(path.join(directory, "stodex.json"), JSON.stringify({ formatter: false, lsp: false })),
      )
      yield* Effect.promise(() => Bun.write(discovered, "export const fixture = async () => ({})"))
      const before = JSON.stringify({ plugin: [pathToFileURL(discovered).href] })
      yield* Effect.promise(() => Bun.write(arbitrary, before))
      const listed = yield* requestInDirectory("/plugin", directory)
      expect(listed.status).toBe(200)
      expect(yield* listed.json).toMatchObject({
        entries: expect.arrayContaining([
          expect.objectContaining({ spec: pathToFileURL(discovered).href, editable: false }),
        ]),
      })
      for (const source of [arbitrary, path.join(directory, ".stodex")]) {
        const response = yield* requestInDirectory(
          "/plugin/uninstall",
          directory,
          post({ spec: pathToFileURL(discovered).href, source }),
        )
        expect(response.status).toBe(400)
        expect(yield* response.json).toMatchObject({
          message: "Plugin is no longer configured in this editable source",
        })
      }
      expect(yield* Effect.promise(() => Bun.file(arbitrary).text())).toBe(before)
      expect(yield* Effect.promise(() => Bun.file(discovered).exists())).toBe(true)
    }),
  30_000,
)

it.live(
  "invalid local plugin manifests report errors without adding configuration",
  () =>
    Effect.gen(function* () {
      const directory = yield* tmpdirScoped()
      yield* Effect.promise(() =>
        Bun.write(path.join(directory, "stodex.json"), JSON.stringify({ formatter: false, lsp: false })),
      )
      yield* Effect.promise(() =>
        Bun.write(path.join(directory, "empty-plugin", "package.json"), JSON.stringify({ name: "no-entrypoints" })),
      )
      const response = yield* requestInDirectory(
        "/plugin/install",
        directory,
        post({ spec: "./empty-plugin", scope: "project" }),
      )
      expect(response.status).toBe(400)
      expect(yield* response.json).toMatchObject({
        message: expect.stringContaining("No supported plugin entrypoints"),
      })
      expect(yield* Effect.promise(() => Bun.file(path.join(directory, ".stodex", "stodex.jsonc")).exists())).toBe(
        false,
      )
    }),
  30_000,
)

it.live(
  "ConfigChange blocks exact project plugin removal without changing the file",
  () =>
    Effect.gen(function* () {
      const directory = yield* tmpdirScoped()
      const plugin = path.join(directory, "safe.js")
      yield* Effect.promise(() => Bun.write(plugin, "export const fixture = async () => ({})"))
      yield* Effect.promise(() =>
        Bun.write(
          path.join(directory, "block.cjs"),
          'process.stdin.resume(); process.stdin.on("end", () => process.exit(2))',
        ),
      )
      const source = path.join(directory, "stodex.json")
      const before = JSON.stringify({
        formatter: false,
        lsp: false,
        plugin: [pathToFileURL(plugin).href],
        hooks: {
          ConfigChange: [
            {
              matcher: "project_settings",
              hooks: [{ type: "command", command: `"${process.execPath.replaceAll("\\", "/")}" ./block.cjs` }],
            },
          ],
        },
      })
      yield* Effect.promise(() => Bun.write(source, before))
      const response = yield* requestInDirectory(
        "/plugin/uninstall",
        directory,
        post({ source, spec: pathToFileURL(plugin).href }),
      )
      expect(response.status).toBe(400)
      expect(yield* response.json).toMatchObject({ message: expect.stringContaining("ConfigChange blocked") })
      expect(yield* Effect.promise(() => Bun.file(source).text())).toBe(before)
    }),
  30_000,
)
