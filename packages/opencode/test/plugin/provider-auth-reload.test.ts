import { expect, spyOn } from "bun:test"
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
import { Plugin } from "@/plugin"
import { ProviderAuth } from "@/provider/auth"
import { TestConfig } from "../fixture/config"
import { provideInstance, TestInstance, tmpdirScoped } from "../fixture/fixture"
import { testEffect } from "../lib/effect"

const it = testEffect(LayerNode.compile(LayerNode.group([CrossSpawnSpawner.node, FSUtil.node, Auth.node])))
const providerID = ProviderV2.ID.make("test-oauth-reload")
const input = { providerID, method: 0 }
const original = { type: "api" as const, key: "original" }

function gate() {
  const entered = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  return { entered, release }
}

function fixture(options: { changed?: boolean; removed?: boolean; singleton?: boolean; block?: string } = {}) {
  return Effect.gen(function* () {
    const directory = (yield* TestInstance).directory
    const fs = yield* FSUtil.Service
    const saved = yield* Auth.Service
    yield* Effect.acquireRelease(saved.get(providerID), (prior) =>
      (prior ? saved.set(providerID, prior) : saved.remove(providerID)).pipe(Effect.orDie),
    )
    yield* saved.set(providerID, original)
    const blocked = gate()
    const requests: { path: string; generation: string; flow: string; code: string | null }[] = []
    const generations = new Map<string, number>()
    const active = new Set<Promise<void>>()
    const server = yield* Effect.acquireRelease(
      Effect.sync(() =>
        Bun.serve({
          hostname: "127.0.0.1",
          port: 0,
          async fetch(request) {
            const done = Promise.withResolvers<void>()
            active.add(done.promise)
            try {
              const url = new URL(request.url)
              const generation = url.searchParams.get("generation") ?? ""
              const flow = url.searchParams.get("flow") ?? ""
              requests.push({ path: url.pathname, generation, flow, code: url.searchParams.get("code") })
              if (`${url.pathname}/${flow}` === options.block) {
                blocked.entered.resolve()
                await blocked.release.promise
              }
              if (url.pathname === "/init") {
                const key = url.searchParams.get("directory") ?? ""
                const next = (generations.get(key) ?? 0) + 1
                generations.set(key, next)
                return Response.json({ generation: next })
              }
              if (url.pathname === "/callback" && flow === "callback-reject")
                return new Response("Local callback failure", { status: 500 })
              return Response.json(
                url.searchParams.get("code") === "bad"
                  ? { type: "failed" }
                  : { type: "success", key: `${generation}:${flow}` },
              )
            } finally {
              done.resolve()
              active.delete(done.promise)
            }
          },
        }),
      ),
      (server) =>
        Effect.promise(async () => {
          blocked.release.resolve()
          try {
            await Promise.all(active)
          } finally {
            await server.stop(true)
          }
        }).pipe(Effect.timeout("5 seconds"), Effect.orDie),
    )
    const file = path.join(directory, ".stodex", "plugin", "reload.ts")
    yield* fs.writeWithDirs(
      file,
      `
      const base = ${JSON.stringify(server.url.origin)};
      let singleton;
      export default { id: "test.oauth-reload", server: async input => {
        const { generation } = await (await fetch(base + "/init?directory=" + encodeURIComponent(input.directory))).json();
        if (${!!options.singleton} && singleton) return singleton;
        if (${!!options.removed} && generation > 1) return {};
        const labels = ${!!options.changed} && generation > 1 ? ["code", "auto", "added"] : ["auto", "code", "removed"];
        const hooks = { auth: { provider: "${providerID}", methods: labels.map(label => label === "removed" || label === "added"
          ? { type: "api", label }
          : { type: "oauth", label, authorize: async inputs => {
              const suffix = "?generation=" + generation + "&flow=" + encodeURIComponent(inputs.flow);
              const ready = await fetch(base + "/authorize" + suffix);
              if (!ready.ok) throw new Error("Local authorization failed");
              await ready.json();
              const complete = async code => {
                const response = await fetch(base + "/callback" + suffix + (code === undefined ? "" : "&code=" + encodeURIComponent(code)));
                if (!response.ok) throw new Error("Local callback failed");
                return response.json();
              };
              return { url: base, method: label === "code" ? "code" : "auto", instructions: String(generation),
                callback: label === "code" ? async code => complete(code) : async () => complete(),
              };
            } }),
        } };
        singleton = hooks;
        return hooks;
      } };
    `,
    )
    const spec = pathToFileURL(file).href
    const layer = LayerNode.compile(LayerNode.group([ProviderAuth.node, Plugin.node, Auth.node]), [
      [
        Config.node,
        TestConfig.layer({
          get: () =>
            Effect.succeed({
              plugin: [spec],
              plugin_origins: [{ spec, source: path.join(directory, "stodex.json"), scope: "local" as const }],
            }),
          directories: () => Effect.succeed([directory]),
        }),
      ],
      [RuntimeFlags.node, RuntimeFlags.layer({ disableDefaultPlugins: true })],
    ])
    return { layer, saved, blocked, requests, directory }
  })
}

it.instance(
  "methods expose additions, removals and reordering after plugin reload",
  () =>
    Effect.gen(function* () {
      const setup = yield* fixture({ changed: true })
      yield* Effect.gen(function* () {
        const auth = yield* ProviderAuth.Service
        const plugins = yield* Plugin.Service
        expect((yield* auth.methods())[providerID]?.map((method) => method.label)).toEqual(["auto", "code", "removed"])
        yield* plugins.reload()
        expect((yield* auth.methods())[providerID]?.map((method) => method.label)).toEqual(["code", "auto", "added"])
      }).pipe(Effect.provide(setup.layer))
    }),
  15000,
)

it.instance(
  "fresh authorization uses the replacement hook and method order",
  () =>
    Effect.gen(function* () {
      const setup = yield* fixture({ changed: true })
      yield* Effect.gen(function* () {
        const auth = yield* ProviderAuth.Service
        const plugins = yield* Plugin.Service
        yield* auth.methods()
        yield* plugins.reload()
        const result = yield* auth.authorize({ ...input, inputs: { flow: "new" } })
        expect(result).toMatchObject({ method: "code", instructions: "2" })
        yield* auth.callback({ ...input, code: "accepted" })
        expect(yield* setup.saved.get(providerID)).toEqual({ type: "api", key: "2:new" })
        expect(setup.requests.at(-1)?.code).toBe("accepted")
      }).pipe(Effect.provide(setup.layer))
    }),
  15000,
)

it.instance(
  "removed authentication hooks disappear and cannot authorize",
  () =>
    Effect.gen(function* () {
      const setup = yield* fixture({ removed: true })
      yield* Effect.gen(function* () {
        const auth = yield* ProviderAuth.Service
        const plugins = yield* Plugin.Service
        yield* auth.methods()
        yield* plugins.reload()
        expect((yield* auth.methods())[providerID]).toBeUndefined()
        expect(Exit.isFailure(yield* auth.authorize({ ...input, inputs: { flow: "new" } }).pipe(Effect.exit))).toBe(
          true,
        )
        expect(setup.requests.filter((request) => request.path === "/authorize")).toHaveLength(0)
      }).pipe(Effect.provide(setup.layer))
    }),
  15000,
)

for (const mode of ["auto", "code", "singleton"] as const) {
  it.instance(
    `reload rejects an old pending ${mode} callback before invoking it`,
    () =>
      Effect.gen(function* () {
        const setup = yield* fixture({ singleton: mode === "singleton", changed: mode === "code" })
        yield* Effect.gen(function* () {
          const auth = yield* ProviderAuth.Service
          const plugins = yield* Plugin.Service
          const request = { providerID, method: mode === "code" ? 1 : 0 }
          yield* auth.authorize({ ...request, inputs: { flow: "old" } })
          const before = yield* plugins.list()
          yield* plugins.reload()
          const after = yield* plugins.list()
          expect(after).not.toBe(before)
          if (mode === "singleton") expect(after[0]).toBe(before[0])
          expect(Exit.isFailure(yield* auth.callback({ ...request, code: "valid" }).pipe(Effect.exit))).toBe(true)
          expect(setup.requests.filter((entry) => entry.path === "/callback")).toHaveLength(0)
          expect(yield* setup.saved.get(providerID)).toEqual(original)
        }).pipe(Effect.provide(setup.layer))
      }),
    15000,
  )
}

it.instance(
  "same-generation manual missing/bad-code retries and method listings preserve the attempt",
  () =>
    Effect.gen(function* () {
      const setup = yield* fixture()
      yield* Effect.gen(function* () {
        const auth = yield* ProviderAuth.Service
        const request = { providerID, method: 1 }
        yield* auth.authorize({ ...request, inputs: { flow: "manual" } })
        expect(Exit.isFailure(yield* auth.callback(request).pipe(Effect.exit))).toBe(true)
        expect(Exit.isFailure(yield* auth.callback({ ...request, code: "bad" }).pipe(Effect.exit))).toBe(true)
        yield* auth.methods()
        yield* auth.callback({ ...request, code: "good" })
        expect(setup.requests.filter((entry) => entry.path === "/callback").map((entry) => entry.code)).toEqual([
          "bad",
          "good",
        ])
        expect(yield* setup.saved.get(providerID)).toEqual({ type: "api", key: "1:manual" })
      }).pipe(Effect.provide(setup.layer))
    }),
  15000,
)

it.instance(
  "reload revokes a running callback without plugin dispose or AbortSignal support",
  () =>
    Effect.gen(function* () {
      const setup = yield* fixture({ block: "/callback/old" })
      yield* Effect.gen(function* () {
        const auth = yield* ProviderAuth.Service
        const plugins = yield* Plugin.Service
        yield* auth.authorize({ ...input, inputs: { flow: "old" } })
        const callback = yield* auth.callback(input).pipe(Effect.exit, Effect.forkChild)
        yield* Effect.promise(() => setup.blocked.entered.promise).pipe(Effect.timeout("5 seconds"))
        yield* plugins.reload()
        setup.blocked.release.resolve()
        expect(Exit.isFailure(yield* Fiber.join(callback).pipe(Effect.timeout("5 seconds")))).toBe(true)
        expect(yield* setup.saved.get(providerID)).toEqual(original)
      }).pipe(Effect.provide(setup.layer))
    }),
  15000,
)

for (const result of ["old", "callback-reject"] as const) {
  it.instance(
    `late ${result} callback cannot clear a replacement attempt`,
    () =>
      Effect.gen(function* () {
        const setup = yield* fixture({ block: `/callback/${result}` })
        yield* Effect.gen(function* () {
          const auth = yield* ProviderAuth.Service
          const plugins = yield* Plugin.Service
          yield* auth.authorize({ ...input, inputs: { flow: result } })
          const callback = yield* auth.callback(input).pipe(Effect.exit, Effect.forkChild)
          yield* Effect.promise(() => setup.blocked.entered.promise).pipe(Effect.timeout("5 seconds"))
          yield* plugins.reload()
          yield* auth.authorize({ ...input, inputs: { flow: "new" } })
          setup.blocked.release.resolve()
          expect(Exit.isFailure(yield* Fiber.join(callback).pipe(Effect.timeout("5 seconds")))).toBe(true)
          yield* auth.callback(input)
          expect(yield* setup.saved.get(providerID)).toEqual({ type: "api", key: "2:new" })
        }).pipe(Effect.provide(setup.layer))
      }),
    15000,
  )
}

for (const replace of [false, true]) {
  it.instance(
    `reload rejects slow authorization${replace ? " without deleting its replacement" : " before any new attempt"}`,
    () =>
      Effect.gen(function* () {
        const setup = yield* fixture({ block: "/authorize/old" })
        yield* Effect.gen(function* () {
          const auth = yield* ProviderAuth.Service
          const plugins = yield* Plugin.Service
          const pending = yield* auth
            .authorize({ ...input, inputs: { flow: "old" } })
            .pipe(Effect.exit, Effect.forkChild)
          yield* Effect.promise(() => setup.blocked.entered.promise).pipe(Effect.timeout("5 seconds"))
          yield* plugins.reload()
          if (replace) yield* auth.authorize({ ...input, inputs: { flow: "new" } })
          setup.blocked.release.resolve()
          expect(Exit.isFailure(yield* Fiber.join(pending).pipe(Effect.timeout("5 seconds")))).toBe(true)
          if (replace) {
            yield* auth.callback(input)
            expect(yield* setup.saved.get(providerID)).toEqual({ type: "api", key: "2:new" })
            return
          }
          expect(Exit.isFailure(yield* auth.callback(input).pipe(Effect.exit))).toBe(true)
          expect(yield* setup.saved.get(providerID)).toEqual(original)
        }).pipe(Effect.provide(setup.layer))
      }),
    15000,
  )
}

it.instance(
  "Auth.set already admitted before reload completes in the existing mutex order",
  () =>
    Effect.gen(function* () {
      const setup = yield* fixture()
      yield* Effect.gen(function* () {
        const auth = yield* ProviderAuth.Service
        const plugins = yield* Plugin.Service
        const saved = yield* Auth.Service
        const blocked = gate()
        const set = saved.set
        const writes: string[] = []
        const observe = spyOn(saved, "set").mockImplementation((key, value) =>
          Effect.gen(function* () {
            writes.push(value.type === "api" ? value.key : value.type)
            if (value.type === "api" && value.key === "1:old") {
              blocked.entered.resolve()
              yield* Effect.promise(() => blocked.release.promise)
            }
            yield* set(key, value)
          }),
        )
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            blocked.release.resolve()
            observe.mockRestore()
          }),
        )
        yield* auth.authorize({ ...input, inputs: { flow: "old" } })
        const callback = yield* auth.callback(input).pipe(Effect.exit, Effect.forkChild)
        yield* Effect.promise(() => blocked.entered.promise).pipe(Effect.timeout("5 seconds"))
        yield* plugins.reload()
        const next = yield* auth.authorize({ ...input, inputs: { flow: "new" } }).pipe(Effect.forkChild)
        blocked.release.resolve()
        expect(Exit.isSuccess(yield* Fiber.join(callback).pipe(Effect.timeout("5 seconds")))).toBe(true)
        yield* Fiber.join(next).pipe(Effect.timeout("5 seconds"))
        expect(yield* saved.get(providerID)).toEqual({ type: "api", key: "1:old" })
        yield* auth.callback(input)
        expect(writes).toEqual(["1:old", "2:new"])
        expect(yield* saved.get(providerID)).toEqual({ type: "api", key: "2:new" })
      }).pipe(Effect.provide(setup.layer))
    }),
  15000,
)

it.instance(
  "plugin reload affects only its directory's pending authorization",
  () =>
    Effect.gen(function* () {
      const setup = yield* fixture()
      const second = yield* tmpdirScoped()
      yield* Effect.gen(function* () {
        const auth = yield* ProviderAuth.Service
        const plugins = yield* Plugin.Service
        yield* auth.authorize({ ...input, inputs: { flow: "first" } })
        yield* auth.authorize({ ...input, inputs: { flow: "second" } }).pipe(provideInstance(second))
        yield* plugins.reload()
        yield* auth.callback(input).pipe(provideInstance(second))
        expect(yield* setup.saved.get(providerID)).toEqual({ type: "api", key: "1:second" })
        expect(Exit.isFailure(yield* auth.callback(input).pipe(Effect.exit))).toBe(true)
        expect(yield* setup.saved.get(providerID)).toEqual({ type: "api", key: "1:second" })
      }).pipe(Effect.provide(setup.layer))
    }),
  15000,
)

it.instance(
  "cold authorization after reload and API selection preserve current method semantics",
  () =>
    Effect.gen(function* () {
      const setup = yield* fixture({ changed: true })
      yield* Effect.gen(function* () {
        const auth = yield* ProviderAuth.Service
        const plugins = yield* Plugin.Service
        yield* plugins.list()
        yield* plugins.reload()
        expect((yield* auth.methods())[providerID]?.map((method) => method.label)).toEqual(["code", "auto", "added"])
        const request = { providerID, method: 1 }
        yield* auth.authorize({ ...request, inputs: { flow: "new" } })
        yield* auth.authorize({ providerID, method: 2 })
        expect(Exit.isFailure(yield* auth.callback(request).pipe(Effect.exit))).toBe(true)
        expect(yield* setup.saved.get(providerID)).toEqual(original)
        yield* auth.authorize({ ...request, inputs: { flow: "accepted" } })
        yield* auth.callback(request)
        expect(yield* setup.saved.get(providerID)).toEqual({ type: "api", key: "2:accepted" })
      }).pipe(Effect.provide(setup.layer))
    }),
  15000,
)

for (const stage of ["authorize", "callback"] as const) {
  it.instance(
    `${stage} rechecks pending ownership after an awaited Plugin.list`,
    () =>
      Effect.gen(function* () {
        const setup = yield* fixture({ block: stage === "authorize" ? "/authorize/old" : undefined })
        yield* Effect.gen(function* () {
          const auth = yield* ProviderAuth.Service
          const plugins = yield* Plugin.Service
          if (stage === "callback") yield* auth.authorize({ ...input, inputs: { flow: "old" } })
          const authorize =
            stage === "authorize"
              ? yield* auth.authorize({ ...input, inputs: { flow: "old" } }).pipe(Effect.exit, Effect.forkChild)
              : undefined
          if (authorize) yield* Effect.promise(() => setup.blocked.entered.promise).pipe(Effect.timeout("5 seconds"))
          const blocked = gate()
          const list = plugins.list
          const wait = { first: true }
          // Delay one real service invocation; all snapshots still come from Plugin.list.
          const observe = spyOn(plugins, "list").mockImplementation(() =>
            Effect.gen(function* () {
              if (wait.first) {
                wait.first = false
                blocked.entered.resolve()
                yield* Effect.promise(() => blocked.release.promise)
              }
              return yield* list()
            }),
          )
          yield* Effect.addFinalizer(() =>
            Effect.sync(() => {
              blocked.release.resolve()
              observe.mockRestore()
            }),
          )
          const callback =
            stage === "callback" ? yield* auth.callback(input).pipe(Effect.exit, Effect.forkChild) : undefined
          setup.blocked.release.resolve()
          yield* Effect.promise(() => blocked.entered.promise).pipe(Effect.timeout("5 seconds"))
          yield* auth.authorize({ ...input, inputs: { flow: "new" } })
          blocked.release.resolve()
          if (authorize)
            expect(Exit.isFailure(yield* Fiber.join(authorize).pipe(Effect.timeout("5 seconds")))).toBe(true)
          if (callback) expect(Exit.isFailure(yield* Fiber.join(callback).pipe(Effect.timeout("5 seconds")))).toBe(true)
          expect(setup.requests.filter((entry) => entry.path === "/callback" && entry.flow === "old")).toHaveLength(0)
          yield* auth.callback(input)
          expect(yield* setup.saved.get(providerID)).toEqual({ type: "api", key: "1:new" })
        }).pipe(Effect.provide(setup.layer))
      }),
    15000,
  )
}
