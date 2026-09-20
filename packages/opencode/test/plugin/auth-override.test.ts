import { describe, expect, test } from "bun:test"
import path from "path"
import { pathToFileURL } from "url"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { Cause, Effect, Exit } from "effect"
import { FSUtil } from "@opencode-ai/core/fs-util"
import { provideInstance, TestInstance, tmpdirScoped } from "../fixture/fixture"
import { ProviderAuth } from "@/provider/auth"

import { RuntimeFlags } from "@/effect/runtime-flags"
import { TestConfig } from "../fixture/config"
import { testEffect } from "../lib/effect"
import { CrossSpawnSpawner } from "@opencode-ai/core/cross-spawn-spawner"
import { ProviderV2 } from "@opencode-ai/core/provider"
import { Config } from "@/config/config"

const it = testEffect(LayerNode.compile(LayerNode.group([CrossSpawnSpawner.node, FSUtil.node])))

function providerAuthLayer(directory: string, plugins: string[]) {
  return LayerNode.compile(ProviderAuth.node, [
    [
      Config.node,
      TestConfig.layer({
        get: () =>
          Effect.succeed({
            plugin: plugins,
            plugin_origins: plugins.map((plugin) => ({
              spec: plugin,
              source: path.join(directory, "stodex.json"),
              scope: "local" as const,
            })),
          }),
        directories: () => Effect.succeed([directory]),
      }),
    ],
    [RuntimeFlags.node, RuntimeFlags.layer()],
  ])
}

describe("plugin.auth-override", () => {
  it.instance("invalid OAuth selections and plugin rejections stay in the typed error channel", () =>
    Effect.gen(function* () {
      const tmp = yield* TestInstance
      const fs = yield* FSUtil.Service
      const file = path.join(tmp.directory, ".stodex", "plugin", "oauth-errors.ts")
      yield* fs.writeWithDirs(file, `export default {
        id: "test.oauth-errors",
        server: async () => ({ auth: { provider: "test-oauth", methods: [
          { type: "oauth", label: "Reject authorization", authorize: async () => { throw new Error("Authorization failed") } },
          { type: "oauth", label: "Reject callback", authorize: async () => ({
            url: "http://127.0.0.1/unused", method: "auto", instructions: "Local fixture",
            callback: async () => { throw new Error("Callback failed") },
          }) },
          { type: "api", label: "API key" },
        ] } }),
      }`)
      yield* Effect.gen(function* () {
        const auth = yield* ProviderAuth.Service
        for (const selection of [
          { providerID: ProviderV2.ID.make("missing-oauth"), method: 0 },
          { providerID: ProviderV2.ID.make("constructor"), method: 0 },
          ...[-1, 0.5, 3].map(method => ({ providerID: ProviderV2.ID.make("test-oauth"), method })),
        ]) {
          const exit = yield* auth.authorize(selection).pipe(Effect.exit)
          expect(Exit.isFailure(exit)).toBe(true)
          if (Exit.isFailure(exit)) expect(Cause.hasDies(exit.cause)).toBe(false)
        }
        const providerID = ProviderV2.ID.make("test-oauth")
        const rejected = yield* auth.authorize({ providerID, method: 0 }).pipe(Effect.exit)
        expect(Exit.isFailure(rejected)).toBe(true)
        if (Exit.isFailure(rejected)) expect(Cause.hasDies(rejected.cause)).toBe(false)
        expect(yield* auth.authorize({ providerID, method: 2 })).toBeUndefined()
        yield* auth.authorize({ providerID, method: 1 })
        const callback = yield* auth.callback({ providerID, method: 1 }).pipe(Effect.exit)
        expect(Exit.isFailure(callback)).toBe(true)
        if (Exit.isFailure(callback)) expect(Cause.hasDies(callback.cause)).toBe(false)
      }).pipe(Effect.provide(providerAuthLayer(tmp.directory, [pathToFileURL(file).href])))
    }), { git: true }, 30000)

  it.instance(
    "user plugin overrides built-in github-copilot auth",
    () =>
      Effect.gen(function* () {
        const tmp = yield* TestInstance
        const fs = yield* FSUtil.Service
        const pluginDir = path.join(tmp.directory, ".stodex", "plugin")

        yield* fs.writeWithDirs(
          path.join(pluginDir, "custom-copilot-auth.ts"),
          [
            "export default {",
            '  id: "demo.custom-copilot-auth",',
            "  server: async () => ({",
            "    auth: {",
            '      provider: "github-copilot",',
            "      methods: [",
            '        { type: "api", label: "Test Override Auth" },',
            "      ],",
            "      loader: async () => ({ access: 'test-token' }),",
            "    },",
            "  }),",
            "}",
            "",
          ].join("\n"),
        )

        const plain = yield* tmpdirScoped({ git: true })
        const plugin = pathToFileURL(path.join(pluginDir, "custom-copilot-auth.ts")).href
        const methods = yield* ProviderAuth.use
          .methods()
          .pipe(Effect.provide(providerAuthLayer(tmp.directory, [plugin])))
        const plainMethods = yield* ProviderAuth.use
          .methods()
          .pipe(Effect.provide(providerAuthLayer(plain, [])), provideInstance(plain))

        const copilot = methods[ProviderV2.ID.make("github-copilot")]
        expect(copilot).toBeDefined()
        expect(copilot.length).toBe(1)
        expect(copilot[0].label).toBe("Test Override Auth")
        expect(plainMethods[ProviderV2.ID.make("github-copilot")][0].label).not.toBe("Test Override Auth")
      }),
    { git: true },
    30000,
  )
})

const file = path.join(import.meta.dir, "../../src/plugin/index.ts")

describe("plugin.config-hook-error-isolation", () => {
  test("config hooks are individually error-isolated in the layer factory", async () => {
    const src = await Bun.file(file).text()

    // Each hook's config call is wrapped in Effect.tryPromise with error logging + Effect.ignore
    expect(src).toContain("plugin config hook failed")

    const pattern =
      /for\s*\(const hook of hooks\)\s*\{[\s\S]*?Effect\.tryPromise[\s\S]*?\.config\?\.\([\s\S]*?plugin config hook failed[\s\S]*?Effect\.ignore/
    expect(pattern.test(src)).toBe(true)
  })
})
