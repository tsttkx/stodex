import { expect } from "bun:test"
import { pathToFileURL } from "node:url"
import path from "node:path"
import { Effect } from "effect"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { CrossSpawnSpawner } from "@opencode-ai/core/cross-spawn-spawner"
import { ProviderV2 } from "@opencode-ai/core/provider"
import { ModelV2 } from "@opencode-ai/core/model"
import { Provider } from "../../src/provider/provider"
import { Env } from "../../src/env"
import { Plugin } from "../../src/plugin/index"
import { ProviderError } from "../../src/provider/error"
import { testEffect } from "../lib/effect"
import { provideTmpdirInstance, tmpdirScoped } from "../fixture/fixture"
import { testProviderConfig } from "../lib/test-provider"

const it = testEffect(
  LayerNode.compile(LayerNode.group([Provider.node, Env.node, Plugin.node, CrossSpawnSpawner.node])),
)

for (const boundary of [
  "request cancellation",
  "undefined init signal",
  "null signal override",
  "init signal override",
  "immutable init",
  "init remains unchanged",
  "mixed-case SSE",
  "SSE subtype suffix",
  "reusable init",
  "cancel rejection",
  "stream heartbeat",
  "omitted chunk timeout",
] as const) {
  it.live(`provider fetch preserves ${boundary}`, () =>
    Effect.gen(function* () {
      const directory = yield* tmpdirScoped()
      const modulePath = path.join(directory, "provider.mjs")
      yield* Effect.promise(() =>
        Bun.write(
          modulePath,
          `
      let fetcher
      export function getFetch() { return fetcher }
      export function createProbe(options) {
        fetcher = options.fetch
        return { languageModel: (modelId) => ({ specificationVersion: "v3", provider: options.name, modelId, supportedUrls: {} }) }
      }
    `,
        ),
      )
      const release = Promise.withResolvers<void>()
      const server = Bun.serve({
        port: 0,
        hostname: "127.0.0.1",
        fetch(request) {
          if (
            ![
              "mixed-case SSE",
              "SSE subtype suffix",
              "reusable init",
              "stream heartbeat",
              "omitted chunk timeout",
            ].includes(boundary) ||
            new URL(request.url).pathname === "/next"
          )
            return new Response("ok")
          const state = { cancelled: false }
          return new Response(
            new ReadableStream<Uint8Array>({
              async start(controller) {
                controller.enqueue(new TextEncoder().encode(": ready\n\n"))
                if (boundary === "stream heartbeat") {
                  for (let index = 0; index < 6; index++) {
                    await Bun.sleep(25)
                    if (state.cancelled) return
                    controller.enqueue(new TextEncoder().encode(": ping\n\n"))
                  }
                  controller.close()
                  return
                }
                await release.promise
                if (!state.cancelled) controller.close()
              },
              cancel() {
                state.cancelled = true
              },
            }),
            {
              headers: {
                "content-type":
                  boundary === "mixed-case SSE"
                    ? "Text/Event-Stream; charset=utf-8"
                    : boundary === "SSE subtype suffix"
                      ? "text/event-stream-extra"
                      : "text/event-stream",
              },
            },
          )
        },
      })
      yield* Effect.addFinalizer(() =>
        Effect.promise(async () => {
          release.resolve()
          await server.stop(true)
        }),
      )
      const config = testProviderConfig(server.url.href)
      yield* provideTmpdirInstance(
        () =>
          Effect.gen(function* () {
            const provider = yield* Provider.Service
            if (boundary === "cancel rejection") {
              const options = (yield* provider.getProvider(ProviderV2.ID.make("test"))).options
              options.fetch = async () =>
                new Response(
                  new ReadableStream<Uint8Array>({
                    pull() {
                      return new Promise<void>(() => {})
                    },
                    cancel() {
                      return Promise.reject(new Error("injected cancellation failure"))
                    },
                  }),
                  { headers: { "content-type": "text/event-stream" } },
                )
            }
            const model = yield* provider.getModel(ProviderV2.ID.make("test"), ModelV2.ID.make("test-model"))
            yield* provider.getLanguage(model)
            const fixture: { getFetch: () => typeof fetch } = yield* Effect.promise(
              () => import(pathToFileURL(modulePath).href),
            )
            const fetcher: typeof fetch = fixture.getFetch()
            if (
              [
                "request cancellation",
                "undefined init signal",
                "null signal override",
                "init signal override",
              ].includes(boundary)
            ) {
              const controller = new AbortController()
              const reason = new Error("cancelled by caller")
              controller.abort(reason)
              const init =
                boundary === "undefined init signal"
                  ? { signal: undefined }
                  : boundary === "null signal override"
                    ? { signal: null }
                    : boundary === "init signal override"
                      ? { signal: new AbortController().signal }
                      : undefined
              const result = yield* Effect.promise(() =>
                fetcher(new Request(server.url, { signal: controller.signal }), init).then(
                  (response) => response.text(),
                  (error: unknown) => error,
                ),
              )
              if (boundary === "null signal override" || boundary === "init signal override") {
                expect(result).toBe("ok")
                return
              }
              expect(result).toBe(reason)
              return
            }
            if (boundary === "immutable init" || boundary === "init remains unchanged") {
              const init = { method: "GET" }
              const response = yield* Effect.promise(() =>
                fetcher(server.url, boundary === "immutable init" ? Object.freeze(init) : init),
              )
              expect(yield* Effect.promise(() => response.text())).toBe("ok")
              expect(init).toEqual({ method: "GET" })
              return
            }
            if (boundary === "reusable init") {
              const init = { method: "GET" }
              const response = yield* Effect.promise(() => fetcher(server.url, init))
              yield* Effect.promise(() => response.body!.cancel("first response no longer needed").catch(() => {}))
              const next = yield* Effect.promise(() => fetcher(new URL("/next", server.url), init))
              expect(yield* Effect.promise(() => next.text())).toBe("ok")
              return
            }
            const response = yield* Effect.promise(() => fetcher(server.url))
            const timer = setTimeout(() => release.resolve(), 400)
            yield* Effect.addFinalizer(() => Effect.sync(() => clearTimeout(timer)))
            const result = yield* Effect.promise(() =>
              response.text().then(
                (text) => text,
                (error: unknown) => error,
              ),
            )
            if (boundary === "SSE subtype suffix" || boundary === "omitted chunk timeout") {
              expect(result).toBe(": ready\n\n")
              return
            }
            if (boundary === "stream heartbeat") {
              expect(result).toBe(": ready\n\n" + ": ping\n\n".repeat(6))
              return
            }
            expect(result).toBeInstanceOf(ProviderError.ResponseStreamError)
            if (boundary === "cancel rejection") yield* Effect.promise(() => Bun.sleep(30))
          }),
        {
          config: {
            ...config,
            provider: {
              test: {
                ...config.provider.test,
                npm: pathToFileURL(modulePath).href,
                options: {
                  ...config.provider.test.options,
                  headerTimeout: 2000,
                  chunkTimeout:
                    boundary === "omitted chunk timeout" ? undefined : boundary === "stream heartbeat" ? 120 : 40,
                },
              },
            },
          },
        },
      )
    }),
  )
}
