import { expect } from "bun:test"
import path from "node:path"
import { Effect, Layer } from "effect"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { CrossSpawnSpawner } from "@opencode-ai/core/cross-spawn-spawner"
import { LSP } from "@/lsp/lsp"
import { Config } from "@/config/config"
import { RuntimeFlags } from "@/effect/runtime-flags"
import { TestInstance } from "../fixture/fixture"
import { testEffect } from "../lib/effect"

const it = testEffect(
  Layer.mergeAll(
    LayerNode.compile(LayerNode.group([LSP.node, Config.node]), [
      [RuntimeFlags.node, RuntimeFlags.layer({ disableLspDownload: true })],
    ]),
    LayerNode.compile(CrossSpawnSpawner.node),
  ),
)
const command = [process.execPath, path.resolve(import.meta.dir, "../fixture/lsp/fake-lsp-server.js")]

for (const name of ["fixture-lsp", "__proto__", "constructor", "toString"]) {
  it.instance(
    `configured own LSP name ${name} launches and reports its real client`,
    () =>
      Effect.gen(function* () {
        const config = yield* Config.Service
        const lsp = yield* LSP.Service
        const directory = (yield* TestInstance).directory
        const current = yield* config.get()
        if (!current.lsp || typeof current.lsp !== "object") throw new Error("LSP dictionary was not loaded")
        expect(Object.hasOwn(current.lsp, name)).toBe(true)
        const file = path.join(directory, "sample.reserved-lsp")
        yield* Effect.promise(() => Bun.write(file, "fixture\n"))
        expect(yield* lsp.hasClients(file)).toBe(true)
        yield* lsp.touchFile(file)
        expect(yield* lsp.status()).toEqual([{ id: name, name, root: "", status: "connected" }])
      }),
    { config: { lsp: { [name]: { command, extensions: [".reserved-lsp"] } } } },
    15_000,
  )
}

it.instance(
  "a prototype-named server coexists with another configured server and keeps its extension selection",
  () =>
    Effect.gen(function* () {
      const lsp = yield* LSP.Service
      const directory = (yield* TestInstance).directory
      const proto = path.join(directory, "sample.reserved-proto")
      const normal = path.join(directory, "sample.reserved-normal")
      yield* Effect.promise(() => Bun.write(proto, "proto\n"))
      yield* Effect.promise(() => Bun.write(normal, "normal\n"))
      expect(yield* lsp.hasClients(proto)).toBe(true)
      expect(yield* lsp.hasClients(normal)).toBe(true)
      yield* lsp.touchFile(proto)
      expect((yield* lsp.status()).map((client) => client.id)).toEqual(["__proto__"])
      yield* lsp.touchFile(normal)
      expect((yield* lsp.status()).map((client) => client.id)).toEqual(["__proto__", "fixture-lsp"])
      yield* lsp.touchFile(proto)
      expect((yield* lsp.status()).map((client) => client.id)).toEqual(["__proto__", "fixture-lsp"])
    }),
  {
    config: {
      lsp: {
        ["__proto__"]: { command, extensions: [".reserved-proto"] },
        "fixture-lsp": { command, extensions: [".reserved-normal"] },
      },
    },
  },
  15_000,
)

it.instance(
  "disabling a prototype-named server preserves the ordinary configured server",
  () =>
    Effect.gen(function* () {
      const config = yield* Config.Service
      const lsp = yield* LSP.Service
      const directory = (yield* TestInstance).directory
      const current = yield* config.get()
      if (!current.lsp || typeof current.lsp !== "object") throw new Error("LSP dictionary was not loaded")
      expect(Object.hasOwn(current.lsp, "__proto__")).toBe(true)
      expect(current.lsp["__proto__"]).toEqual({ disabled: true })
      const proto = path.join(directory, "sample.reserved-proto")
      const normal = path.join(directory, "sample.reserved-normal")
      yield* Effect.promise(() => Bun.write(proto, "proto\n"))
      yield* Effect.promise(() => Bun.write(normal, "normal\n"))
      expect(yield* lsp.hasClients(proto)).toBe(false)
      yield* lsp.touchFile(proto)
      expect(yield* lsp.status()).toEqual([])
      yield* lsp.touchFile(normal)
      expect(yield* lsp.status()).toEqual([{ id: "fixture-lsp", name: "fixture-lsp", root: "", status: "connected" }])
    }),
  {
    config: {
      lsp: {
        ["__proto__"]: { disabled: true },
        "fixture-lsp": { command, extensions: [".reserved-normal"] },
      },
    },
  },
  15_000,
)
