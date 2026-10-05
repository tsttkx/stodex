import { expect } from "bun:test"
import path from "node:path"
import { pathToFileURL } from "node:url"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { CrossSpawnSpawner } from "@opencode-ai/core/cross-spawn-spawner"
import { FSUtil } from "@opencode-ai/core/fs-util"
import { ProviderV2 } from "@opencode-ai/core/provider"
import { Effect, Exit, Fiber } from "effect"
import { Auth } from "@/auth"
import { Config } from "@/config/config"
import { RuntimeFlags } from "@/effect/runtime-flags"
import { ProviderAuth } from "@/provider/auth"
import { InstanceStore } from "@/project/instance-store"
import { TestConfig } from "../fixture/config"
import { TestInstance } from "../fixture/fixture"
import { testEffect } from "../lib/effect"

const it = testEffect(LayerNode.compile(LayerNode.group([CrossSpawnSpawner.node, FSUtil.node, Auth.node])))
const providerID = ProviderV2.ID.make("test-oauth-lifecycle")

function fixture(block?: string) {
  return Effect.gen(function* () {
    const directory = (yield* TestInstance).directory
    const fs = yield* FSUtil.Service
    const saved = yield* Auth.Service
    yield* Effect.acquireRelease(saved.get(providerID), (prior) =>
      (prior ? saved.set(providerID, prior) : saved.remove(providerID)).pipe(Effect.orDie),
    )
    yield* saved.remove(providerID)
    const entered = Promise.withResolvers<void>()
    const repeated = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const calls: string[] = []
    const server = yield* Effect.acquireRelease(
      Effect.sync(() =>
        Bun.serve({
          hostname: "127.0.0.1",
          port: 0,
          async fetch(request) {
            const url = new URL(request.url)
            calls.push(url.pathname)
            if (url.pathname === block) {
              entered.resolve()
              if (calls.filter((call) => call === block).length > 1) repeated.resolve()
              await release.promise
            }
            if (url.pathname === "/callback/oauth")
              return Response.json({
                type: "success",
                access: "access",
                refresh: "refresh",
                expires: 123,
                accountId: "account",
                enterpriseUrl: "https://example.test",
              })
            if (url.pathname === "/callback/metadata")
              return Response.json({ type: "success", key: "metadata", metadata: { account: "fixture" } })
            return Response.json(
              url.searchParams.get("code") === "bad"
                ? { type: "failed" }
                : { type: "success", key: url.pathname.split("/").at(-1) },
            )
          },
        }),
      ),
      (server) =>
        Effect.sync(() => {
          release.resolve()
          server.stop(true)
        }),
    )
    const file = path.join(directory, ".stodex", "plugin", "lifecycle.ts")
    yield* fs.writeWithDirs(
      file,
      `export default {
      id: "test.oauth-lifecycle",
      server: async () => ({ auth: { provider: "${providerID}", methods: [
        ...["auto", "code"].map(method => ({ type: "oauth", label: method,
          authorize: async inputs => {
            await fetch(${JSON.stringify(server.url.origin)} + "/authorize/" + inputs.flow);
            if (inputs.flow === "reject") throw new Error("Local authorization failure");
            return { url: ${JSON.stringify(server.url.origin)}, method, instructions: "Local fixture",
              callback: async code => (await fetch(${JSON.stringify(server.url.origin)} + "/callback/" + inputs.flow + "?code=" + encodeURIComponent(code ?? ""))).json(),
            };
          },
        })),
        { type: "api", label: "API key" },
      ] } }),
    }`,
    )
    const plugin = pathToFileURL(file).href
    const layer = LayerNode.compile(ProviderAuth.node, [
      [
        Config.node,
        TestConfig.layer({
          get: () =>
            Effect.succeed({
              plugin: [plugin],
              plugin_origins: [{ spec: plugin, source: path.join(directory, "stodex.json"), scope: "local" as const }],
            }),
          directories: () => Effect.succeed([directory]),
        }),
      ],
      [RuntimeFlags.node, RuntimeFlags.layer()],
    ])
    return { layer, saved, entered: entered.promise, repeated: repeated.promise, release: release.resolve, calls }
  })
}

for (const flow of ["oauth", "metadata"] as const) {
  it.instance(
    `successful ${flow} credentials retain all supported fields`,
    () =>
      Effect.gen(function* () {
        const setup = yield* fixture()
        yield* Effect.gen(function* () {
          const auth = yield* ProviderAuth.Service
          yield* auth.authorize({ providerID, method: 0, inputs: { flow } })
          yield* auth.callback({ providerID, method: 0 })
          expect(yield* setup.saved.get(providerID)).toEqual(
            flow === "oauth"
              ? {
                  type: "oauth",
                  access: "access",
                  refresh: "refresh",
                  expires: 123,
                  accountId: "account",
                  enterpriseUrl: "https://example.test",
                }
              : { type: "api", key: "metadata", metadata: { account: "fixture" } },
          )
        }).pipe(Effect.provide(setup.layer))
      }),
    { git: true },
  )
}

it.instance(
  "failed reauthorization cannot revive an older pending attempt",
  () =>
    Effect.gen(function* () {
      const setup = yield* fixture()
      yield* Effect.gen(function* () {
        const auth = yield* ProviderAuth.Service
        yield* auth.authorize({ providerID, method: 0, inputs: { flow: "old" } })
        expect(
          Exit.isFailure(
            yield* auth.authorize({ providerID, method: 0, inputs: { flow: "reject" } }).pipe(Effect.exit),
          ),
        ).toBe(true)
        expect(Exit.isFailure(yield* auth.callback({ providerID, method: 0 }).pipe(Effect.exit))).toBe(true)
        expect(yield* setup.saved.get(providerID)).toBeUndefined()
      }).pipe(Effect.provide(setup.layer))
    }),
  { git: true },
)

it.instance(
  "a superseded callback failure cannot clear the new pending attempt",
  () =>
    Effect.gen(function* () {
      const setup = yield* fixture("/callback/old")
      yield* Effect.gen(function* () {
        const auth = yield* ProviderAuth.Service
        yield* auth.authorize({ providerID, method: 1, inputs: { flow: "old" } })
        const old = yield* auth.callback({ providerID, method: 1, code: "bad" }).pipe(Effect.exit, Effect.forkChild)
        yield* Effect.promise(() => setup.entered)
        yield* auth.authorize({ providerID, method: 0, inputs: { flow: "new" } })
        setup.release()
        expect(Exit.isFailure(yield* Fiber.join(old))).toBe(true)
        yield* auth.callback({ providerID, method: 0 })
        expect(yield* setup.saved.get(providerID)).toMatchObject({ key: "new" })
      }).pipe(Effect.provide(setup.layer))
    }),
  { git: true },
)

it.instance(
  "successful provider callbacks are consumed once",
  () =>
    Effect.gen(function* () {
      const setup = yield* fixture()
      yield* Effect.gen(function* () {
        const auth = yield* ProviderAuth.Service
        yield* auth.authorize({ providerID, method: 0, inputs: { flow: "first" } })
        yield* auth.callback({ providerID, method: 0 })
        expect(yield* setup.saved.get(providerID)).toMatchObject({ key: "first" })
        expect(Exit.isFailure(yield* auth.callback({ providerID, method: 0 }).pipe(Effect.exit))).toBe(true)
        expect(setup.calls.filter((call) => call === "/callback/first")).toHaveLength(1)
      }).pipe(Effect.provide(setup.layer))
    }),
  { git: true },
)

it.instance(
  "callback method must match the authorized method without consuming it",
  () =>
    Effect.gen(function* () {
      const setup = yield* fixture()
      yield* Effect.gen(function* () {
        const auth = yield* ProviderAuth.Service
        yield* auth.authorize({ providerID, method: 1, inputs: { flow: "code" } })
        expect(Exit.isFailure(yield* auth.callback({ providerID, method: 0, code: "valid" }).pipe(Effect.exit))).toBe(
          true,
        )
        expect(setup.calls.filter((call) => call.startsWith("/callback/"))).toHaveLength(0)
        yield* auth.callback({ providerID, method: 1, code: "valid" })
        expect(yield* setup.saved.get(providerID)).toMatchObject({ key: "code" })
      }).pipe(Effect.provide(setup.layer))
    }),
  { git: true },
)

it.instance(
  "a superseded callback cannot overwrite a newer login",
  () =>
    Effect.gen(function* () {
      const setup = yield* fixture("/callback/old")
      yield* Effect.gen(function* () {
        const auth = yield* ProviderAuth.Service
        yield* auth.authorize({ providerID, method: 0, inputs: { flow: "old" } })
        const old = yield* auth.callback({ providerID, method: 0 }).pipe(Effect.exit, Effect.forkChild)
        yield* Effect.promise(() => setup.entered)
        yield* auth.authorize({ providerID, method: 0, inputs: { flow: "new" } })
        yield* auth.callback({ providerID, method: 0 })
        setup.release()
        const exit = yield* Fiber.join(old)
        expect(yield* setup.saved.get(providerID)).toMatchObject({ key: "new" })
        expect(Exit.isFailure(exit)).toBe(true)
      }).pipe(Effect.provide(setup.layer))
    }),
  { git: true },
)

it.instance(
  "out-of-order authorization responses retain the latest attempt",
  () =>
    Effect.gen(function* () {
      const setup = yield* fixture("/authorize/old")
      yield* Effect.gen(function* () {
        const auth = yield* ProviderAuth.Service
        const old = yield* auth
          .authorize({ providerID, method: 0, inputs: { flow: "old" } })
          .pipe(Effect.exit, Effect.forkChild)
        yield* Effect.promise(() => setup.entered)
        yield* auth.authorize({ providerID, method: 0, inputs: { flow: "new" } })
        setup.release()
        const exit = yield* Fiber.join(old)
        yield* auth.callback({ providerID, method: 0 })
        expect(yield* setup.saved.get(providerID)).toMatchObject({ key: "new" })
        expect(Exit.isFailure(exit)).toBe(true)
      }).pipe(Effect.provide(setup.layer))
    }),
  { git: true },
)

it.instance(
  "concurrent callbacks do not exchange the same grant twice",
  () =>
    Effect.gen(function* () {
      const setup = yield* fixture("/callback/first")
      yield* Effect.gen(function* () {
        const auth = yield* ProviderAuth.Service
        yield* auth.authorize({ providerID, method: 0, inputs: { flow: "first" } })
        const first = yield* auth.callback({ providerID, method: 0 }).pipe(Effect.forkChild)
        yield* Effect.promise(() => setup.entered)
        for (const attempt of [1, 2, 3]) {
          const duplicate = yield* Effect.raceFirst(
            auth.callback({ providerID, method: 0 }).pipe(Effect.exit),
            Effect.promise(() => setup.repeated),
          )
          expect(duplicate !== undefined && Exit.isFailure(duplicate), `duplicate ${attempt}`).toBe(true)
        }
        setup.release()
        yield* Fiber.join(first)
        expect(setup.calls.filter((call) => call === "/callback/first")).toHaveLength(1)
      }).pipe(Effect.provide(setup.layer))
    }),
  { git: true },
)

it.instance(
  "missing and rejected manual codes can be corrected within the same attempt",
  () =>
    Effect.gen(function* () {
      const setup = yield* fixture()
      yield* Effect.gen(function* () {
        const auth = yield* ProviderAuth.Service
        yield* auth.authorize({ providerID, method: 1, inputs: { flow: "manual" } })
        expect(Exit.isFailure(yield* auth.callback({ providerID, method: 1 }).pipe(Effect.exit))).toBe(true)
        expect(Exit.isFailure(yield* auth.callback({ providerID, method: 1, code: "bad" }).pipe(Effect.exit))).toBe(
          true,
        )
        yield* auth.callback({ providerID, method: 1, code: "good" })
        expect(yield* setup.saved.get(providerID)).toMatchObject({ key: "manual" })
        expect(setup.calls.filter((call) => call === "/callback/manual")).toHaveLength(2)
      }).pipe(Effect.provide(setup.layer))
    }),
  { git: true },
)

it.instance(
  "choosing API-key authorization invalidates an older OAuth attempt",
  () =>
    Effect.gen(function* () {
      const setup = yield* fixture()
      yield* Effect.gen(function* () {
        const auth = yield* ProviderAuth.Service
        yield* auth.authorize({ providerID, method: 0, inputs: { flow: "old" } })
        yield* auth.authorize({ providerID, method: 2 })
        expect(Exit.isFailure(yield* auth.callback({ providerID, method: 0 }).pipe(Effect.exit))).toBe(true)
        expect(yield* setup.saved.get(providerID)).toBeUndefined()
      }).pipe(Effect.provide(setup.layer))
    }),
  { git: true },
)

for (const stage of ["authorize", "callback"] as const) {
  for (const action of ["interrupt", "dispose"] as const) {
    it.instance(
      `${action} during ${stage} cannot persist a late result or retain a pending callback`,
      () =>
        Effect.gen(function* () {
          const setup = yield* fixture(`/${stage}/old`)
          const directory = (yield* TestInstance).directory
          const instances = yield* InstanceStore.Service
          yield* Effect.gen(function* () {
            const auth = yield* ProviderAuth.Service
            if (stage === "callback") yield* auth.authorize({ providerID, method: 0, inputs: { flow: "old" } })
            const old = yield* (
              stage === "authorize"
                ? auth.authorize({ providerID, method: 0, inputs: { flow: "old" } })
                : auth.callback({ providerID, method: 0 })
            ).pipe(Effect.exit, Effect.forkChild)
            yield* Effect.promise(() => setup.entered)
            if (action === "interrupt") yield* Fiber.interrupt(old)
            if (action === "dispose") yield* instances.disposeDirectory(directory)
            expect(Exit.isFailure(yield* auth.callback({ providerID, method: 0 }).pipe(Effect.exit))).toBe(true)
            yield* auth.authorize({ providerID, method: 0, inputs: { flow: "new" } })
            yield* auth.callback({ providerID, method: 0 })
            setup.release()
            if (action === "dispose") expect(Exit.isFailure(yield* Fiber.join(old))).toBe(true)
            expect(yield* setup.saved.get(providerID)).toMatchObject({ key: "new" })
          }).pipe(Effect.provide(setup.layer))
        }),
      { git: true },
    )
  }
}
