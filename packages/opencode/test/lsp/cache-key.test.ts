import { expect } from "bun:test"
import fs from "node:fs/promises"
import path from "node:path"
import { pathToFileURL } from "node:url"
import { Effect, Exit, Fiber, Layer, Schema } from "effect"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { CrossSpawnSpawner } from "@opencode-ai/core/cross-spawn-spawner"
import { ConfigLSPV1 } from "@opencode-ai/core/v1/config/lsp"
import { LSP } from "@/lsp/lsp"
import { Config } from "@/config/config"
import { RuntimeFlags } from "@/effect/runtime-flags"
import { TestInstance } from "../fixture/fixture"
import { awaitWithTimeout, pollWithTimeout, testEffect } from "../lib/effect"

const it = testEffect(
  Layer.mergeAll(
    LayerNode.compile(LayerNode.group([LSP.node, Config.node]), [
      [RuntimeFlags.node, RuntimeFlags.layer({ disableLspDownload: true })],
    ]),
    LayerNode.compile(CrossSpawnSpawner.node),
  ),
)
const customID = `${path.sep}nestedtypescript`
const command = [process.execPath, path.join(import.meta.dir, "../fixture/lsp/cache-key-server.ts")]
const Receipt = Schema.Struct({
  identity: Schema.String,
  pid: Schema.Number,
  cwd: Schema.String,
  rootUri: Schema.String,
})

it.instance(
  "a failed LSP pair does not disable a different root and server ID",
  () =>
    Effect.gen(function* () {
      const fixture = yield* prepare()
      const lsp = yield* LSP.Service
      expect(yield* lsp.hasClients(fixture.custom)).toBe(true)
      yield* lsp.touchFile(fixture.builtin)
      const failure = yield* receipts(fixture.nested, "builtin")
      expect(failure).toHaveLength(1)
      expect(failure[0]).toMatchObject({ cwd: fixture.nested, rootUri: pathToFileURL(fixture.nested).href })
      expect(yield* lsp.hasClients(fixture.builtin)).toBe(false)
      const customAvailable = yield* lsp.hasClients(fixture.custom)
      yield* lsp.touchFile(fixture.custom)
      yield* lsp.touchFile(fixture.control)
      const status = yield* lsp.status()
      expect(status.some((client) => client.id === "control")).toBe(true)
      expect(customAvailable).toBe(true)
      expect(status).toContainEqual({ id: customID, name: customID, root: "", status: "connected" })
      yield* lsp.touchFile(fixture.builtin)
      expect(yield* receipts(fixture.nested, "builtin")).toEqual(failure)
      expect(yield* receipts(fixture.directory, "custom")).toHaveLength(1)
    }),
  { config: { lsp: configured("fail") } },
  30_000,
)

it.instance(
  "healthy pairs keep their actual roots and existing clients across repeated calls",
  () =>
    Effect.gen(function* () {
      const fixture = yield* prepare()
      const lsp = yield* LSP.Service
      for (const file of [fixture.builtin, fixture.custom, fixture.builtin, fixture.custom]) {
        expect(yield* lsp.hover({ file, line: 0, character: 0 })).toEqual([
          {
            contents: {
              kind: "plaintext",
              value: file === fixture.builtin ? `builtin:${fixture.nested}` : `custom:${fixture.directory}`,
            },
          },
        ])
      }
      expect(yield* lsp.status()).toEqual([
        { id: "typescript", name: "typescript", root: "nested", status: "connected" },
        { id: customID, name: customID, root: "", status: "connected" },
      ])
      expect(yield* receipts(fixture.nested, "builtin")).toHaveLength(1)
      expect(yield* receipts(fixture.directory, "custom")).toHaveLength(1)
    }),
  { config: { lsp: configured("healthy") } },
  30_000,
)

it.instance(
  "an independent pair initializes while a colliding pair is held before its initialize response",
  () =>
    Effect.gen(function* () {
      const fixture = yield* prepare()
      const lsp = yield* LSP.Service
      yield* Effect.gen(function* () {
        const first = yield* lsp.hover({ file: fixture.builtin, line: 0, character: 0 }).pipe(Effect.forkChild)
        yield* ready(fixture.nested, "builtin")
        const second = yield* lsp.hover({ file: fixture.custom, line: 0, character: 0 }).pipe(Effect.forkChild)
        const independent = yield* awaitWithTimeout(
          Fiber.join(second),
          "custom LSP pair waited for unrelated initialization",
          "3 seconds",
        ).pipe(Effect.exit)
        yield* release(fixture.nested)
        const results = yield* awaitWithTimeout(
          Effect.all([Fiber.join(first), Fiber.join(second)]),
          "released LSP calls did not settle",
          "5 seconds",
        )
        expect(results[0]).toEqual([{ contents: { kind: "plaintext", value: `builtin:${fixture.nested}` } }])
        expect(Exit.isSuccess(independent)).toBe(true)
        expect(results[1]).toEqual([{ contents: { kind: "plaintext", value: `custom:${fixture.directory}` } }])
        expect(yield* receipts(fixture.nested, "builtin")).toHaveLength(1)
        expect(yield* receipts(fixture.directory, "custom")).toHaveLength(1)
        expect(yield* lsp.status()).toHaveLength(2)
      }).pipe(Effect.ensuring(release(fixture.nested)))
    }),
  { config: { lsp: configured("hold") } },
  30_000,
)

it.instance(
  "concurrent calls to one held pair still create only one client",
  () =>
    Effect.gen(function* () {
      const fixture = yield* prepare()
      const lsp = yield* LSP.Service
      yield* Effect.gen(function* () {
        const first = yield* lsp.hover({ file: fixture.builtin, line: 0, character: 0 }).pipe(Effect.forkChild)
        yield* ready(fixture.nested, "builtin")
        const second = yield* lsp.hover({ file: fixture.builtin, line: 1, character: 0 }).pipe(Effect.forkChild)
        const third = yield* lsp.touchFile(fixture.builtin).pipe(Effect.forkChild)
        // An actual independent server response proves progress while the first pair remains held.
        expect(
          yield* awaitWithTimeout(
            lsp.hover({ file: fixture.control, line: 0, character: 0 }),
            "control server did not initialize",
            "3 seconds",
          ),
        ).toEqual([{ contents: { kind: "plaintext", value: `control:${fixture.directory}` } }])
        yield* release(fixture.nested)
        const results = yield* awaitWithTimeout(
          Effect.all([Fiber.join(first), Fiber.join(second), Fiber.join(third)]),
          "same-pair calls did not settle",
          "5 seconds",
        )
        expect(results.slice(0, 2)).toEqual([
          [{ contents: { kind: "plaintext", value: `builtin:${fixture.nested}` } }],
          [{ contents: { kind: "plaintext", value: `builtin:${fixture.nested}` } }],
        ])
        expect(yield* receipts(fixture.nested, "builtin")).toHaveLength(1)
        expect((yield* lsp.status()).filter((client) => client.id === "typescript")).toHaveLength(1)
        yield* lsp.touchFile(fixture.builtin)
        expect(yield* receipts(fixture.nested, "builtin")).toHaveLength(1)
      }).pipe(Effect.ensuring(release(fixture.nested)))
    }),
  { config: { lsp: configured("hold") } },
  30_000,
)

function configured(mode: "healthy" | "fail" | "hold") {
  return {
    ...Object.fromEntries(ConfigLSPV1.builtinServerIds.map((id) => [id, { disabled: true as const }])),
    typescript: { command, extensions: [".cache-builtin"], initialization: { identity: "builtin", mode } },
    [customID]: { command, extensions: [".cache-custom"], initialization: { identity: "custom", mode: "healthy" } },
    control: { command, extensions: [".cache-control"], initialization: { identity: "control", mode: "healthy" } },
  }
}

function prepare() {
  return Effect.gen(function* () {
    const directory = (yield* TestInstance).directory
    const nested = path.join(directory, "nested")
    const builtin = path.join(nested, "sample.cache-builtin")
    const custom = path.join(directory, "sample.cache-custom")
    const control = path.join(directory, "sample.cache-control")
    yield* Effect.promise(() =>
      Promise.all([
        Bun.write(path.join(nested, "package-lock.json"), "{}\n"),
        Bun.write(builtin, "builtin\n"),
        Bun.write(custom, "custom\n"),
        Bun.write(control, "control\n"),
      ]),
    )
    const config = yield* Config.Service
    const loaded = yield* config.get()
    if (!loaded.lsp || typeof loaded.lsp !== "object") throw new Error("Real Config did not load LSP dictionary")
    expect(Object.hasOwn(loaded.lsp, customID)).toBe(true)
    expect(loaded.lsp[customID]).toMatchObject({ command, extensions: [".cache-custom"] })
    expect(nested + "typescript").toBe(directory + customID)
    return { directory, nested, builtin, custom, control }
  })
}

function receipts(directory: string, identity: string) {
  return Effect.promise(async () =>
    Promise.all(
      (await fs.readdir(directory))
        .filter((file) => file.startsWith(`cache-ready-${identity}-`) && file.endsWith(".json"))
        .map(async (file) => Schema.decodeUnknownSync(Receipt)(await Bun.file(path.join(directory, file)).json())),
    ),
  )
}

function ready(directory: string, identity: string) {
  return pollWithTimeout(
    receipts(directory, identity).pipe(Effect.map((entries) => (entries.length > 0 ? entries : undefined))),
    "actual server initialize was not reached",
    "5 seconds",
  )
}

function release(directory: string) {
  return Effect.promise(() => Bun.write(path.join(directory, "release-cache-init"), "released\n"))
}
