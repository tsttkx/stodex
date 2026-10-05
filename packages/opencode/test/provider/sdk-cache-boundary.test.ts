import { expect } from "bun:test"
import path from "node:path"
import { pathToFileURL } from "node:url"
import { Effect, Exit } from "effect"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { CrossSpawnSpawner } from "@opencode-ai/core/cross-spawn-spawner"
import { ProviderV2 } from "@opencode-ai/core/provider"
import { ModelV2 } from "@opencode-ai/core/model"
import { Provider } from "../../src/provider/provider"
import { Env } from "../../src/env"
import { Plugin } from "../../src/plugin/index"
import { testEffect } from "../lib/effect"
import { provideTmpdirInstance, tmpdirScoped } from "../fixture/fixture"
import { testProviderConfig } from "../lib/test-provider"

const it = testEffect(
  LayerNode.compile(LayerNode.group([Provider.node, Env.node, Plugin.node, CrossSpawnSpawner.node])),
)

it.live("concurrent SDK initialization can retry after a factory failure", () =>
  Effect.gen(function* () {
    const directory = yield* tmpdirScoped()
    const modulePath = path.join(directory, "provider.mjs")
    yield* Effect.promise(() =>
      Bun.write(
        modulePath,
        `
      export let attempts = 0
      export function createProbe(options) {
        if (++attempts === 1) throw new Error("fixture initialization failure")
        return { languageModel: (modelId) => ({ specificationVersion: "v3", provider: options.name, modelId, supportedUrls: {} }) }
      }
    `,
      ),
    )
    const config = testProviderConfig("http://127.0.0.1:1")
    yield* provideTmpdirInstance(
      () =>
        Effect.gen(function* () {
          const provider = yield* Provider.Service
          const first = yield* provider.getModel(ProviderV2.ID.make("test"), ModelV2.ID.make("first"))
          const second = yield* provider.getModel(ProviderV2.ID.make("test"), ModelV2.ID.make("second"))
          expect(Exit.isFailure(yield* Effect.exit(provider.getLanguage(first)))).toBe(true)
          const languages = yield* Effect.all([provider.getLanguage(first), provider.getLanguage(second)], {
            concurrency: "unbounded",
          })
          expect(languages.map((model) => model.modelId)).toEqual(["first", "second"])
          expect(yield* provider.getLanguage(first)).toBe(languages[0])
          const fixture: { attempts: number } = yield* Effect.promise(() => import(pathToFileURL(modulePath).href))
          expect(fixture.attempts).toBe(2)
        }),
      {
        config: {
          ...config,
          provider: {
            test: {
              ...config.provider.test,
              npm: pathToFileURL(modulePath).href,
              models: {
                first: { ...config.provider.test.models["test-model"], id: "first" },
                second: { ...config.provider.test.models["test-model"], id: "second" },
              },
            },
          },
        },
      },
    )
  }),
)

for (const scenario of [
  { transport: "different", concurrency: 1 },
  { transport: "shared", concurrency: 1 },
  { transport: "different", concurrency: "unbounded" },
  { transport: "shared", concurrency: "unbounded" },
] as const) {
  it.live(
    `SDK cache preserves ${scenario.transport} model fetch callbacks with concurrency ${scenario.concurrency}`,
    () =>
      Effect.gen(function* () {
        const directory = yield* tmpdirScoped()
        const modulePath = path.join(directory, "provider.mjs")
        yield* Effect.promise(() =>
          Bun.write(
            modulePath,
            `
    export const creations = []
    export function createProbe(options) {
      creations.push(options)
      return { languageModel: (modelId) => ({
        specificationVersion: "v3", provider: options.name, modelId, supportedUrls: {},
        async doGenerate() {
          const response = await options.fetch("http://127.0.0.1:1/fixture")
          return { content: [{ type: "text", text: await response.text() }], finishReason: { unified: "stop", raw: "stop" }, warnings: [], usage: { inputTokens: { total: 0 }, outputTokens: { total: 0 } } }
        },
      }) }
    }
  `,
          ),
        )
        const config = testProviderConfig("http://127.0.0.1:1")
        yield* provideTmpdirInstance(
          () =>
            Effect.gen(function* () {
              const provider = yield* Provider.Service
              const first = yield* provider.getModel(ProviderV2.ID.make("test"), ModelV2.ID.make("first"))
              const second = yield* provider.getModel(ProviderV2.ID.make("test"), ModelV2.ID.make("second"))
              first.options.fetch = async () => new Response("first transport")
              second.options.fetch =
                scenario.transport === "shared" ? first.options.fetch : async () => new Response("second transport")
              const [firstLanguage, secondLanguage] = yield* Effect.all(
                [provider.getLanguage(first), provider.getLanguage(second)],
                { concurrency: scenario.concurrency },
              )
              expect(yield* provider.getLanguage(first)).toBe(firstLanguage)
              expect((yield* Effect.promise(() => firstLanguage.doGenerate({ prompt: [] }))).content).toEqual([
                { type: "text", text: "first transport" },
              ])
              expect((yield* Effect.promise(() => secondLanguage.doGenerate({ prompt: [] }))).content).toEqual([
                { type: "text", text: scenario.transport === "shared" ? "first transport" : "second transport" },
              ])
              const fixture: { creations: unknown[] } = yield* Effect.promise(
                () => import(pathToFileURL(modulePath).href),
              )
              expect(fixture.creations).toHaveLength(scenario.transport === "shared" ? 1 : 2)
            }),
          {
            config: {
              ...config,
              provider: {
                test: {
                  ...config.provider.test,
                  npm: pathToFileURL(modulePath).href,
                  models: {
                    first: { ...config.provider.test.models["test-model"], id: "first" },
                    second: { ...config.provider.test.models["test-model"], id: "second" },
                  },
                },
              },
            },
          },
        )
      }),
  )
}

it.live("language cache keeps provider and model IDs separate when they contain slashes", () =>
  Effect.gen(function* () {
    const directory = yield* tmpdirScoped()
    const modulePath = path.join(directory, "provider.mjs")
    yield* Effect.promise(() =>
      Bun.write(
        modulePath,
        `
    export function createProbe(options) {
      return { languageModel: (modelId) => ({ specificationVersion: "v3", provider: options.name, modelId, supportedUrls: {} }) }
    }
  `,
      ),
    )
    const config = testProviderConfig("http://127.0.0.1:1")
    yield* provideTmpdirInstance(
      () =>
        Effect.gen(function* () {
          const provider = yield* Provider.Service
          const first = yield* provider.getModel(ProviderV2.ID.make("one/two"), ModelV2.ID.make("three"))
          const second = yield* provider.getModel(ProviderV2.ID.make("one"), ModelV2.ID.make("two/three"))
          const firstLanguage = yield* provider.getLanguage(first)
          const secondLanguage = yield* provider.getLanguage(second)
          expect(yield* provider.getLanguage(second)).toBe(secondLanguage)
          expect([firstLanguage.provider, firstLanguage.modelId]).toEqual(["one/two", "three"])
          expect([secondLanguage.provider, secondLanguage.modelId]).toEqual(["one", "two/three"])
        }),
      {
        config: {
          ...config,
          provider: {
            "one/two": {
              ...config.provider.test,
              npm: pathToFileURL(modulePath).href,
              models: { three: { ...config.provider.test.models["test-model"], id: "three" } },
            },
            one: {
              ...config.provider.test,
              npm: pathToFileURL(modulePath).href,
              models: { "two/three": { ...config.provider.test.models["test-model"], id: "two/three" } },
            },
          },
        },
      },
    )
  }),
)
