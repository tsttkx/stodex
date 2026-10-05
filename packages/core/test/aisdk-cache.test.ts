import { describe, expect } from "bun:test"
import { createOpenAICompatible } from "@ai-sdk/openai-compatible"
import { AISDK } from "@opencode-ai/core/aisdk"
import { ModelV2 } from "@opencode-ai/core/model"
import { ProviderV2 } from "@opencode-ai/core/provider"
import { Deferred, Effect, Fiber } from "effect"
import { testEffect } from "./lib/effect"

const it = testEffect(AISDK.locationLayer)

function model(provider: string, id: string, apiID = id, settings: Record<string, unknown> = {}) {
  return ModelV2.Info.make({
    ...ModelV2.Info.empty(ProviderV2.ID.make(provider), ModelV2.ID.make(id)),
    api: { type: "aisdk", package: "@ai-sdk/openai-compatible", id: ModelV2.ID.make(apiID), settings },
  })
}

const register = Effect.gen(function* () {
  const aisdk = yield* AISDK.Service
  yield* aisdk.hook.sdk((event) => {
    event.sdk = createOpenAICompatible({
      name: event.model.providerID,
      baseURL: "https://test.invalid/v1",
      ...event.options,
    })
  })
  return aisdk
})

describe("AISDK cache", () => {
  it.effect("does not share an absent variant with a variant named default", () =>
    Effect.gen(function* () {
      const aisdk = yield* register
      const initial = model("provider", "alias")
      yield* aisdk.hook.language((event) => {
        event.language = createOpenAICompatible({ name: "test", baseURL: "https://test.invalid/v1" }).languageModel(
          event.model.request.variant ?? "unset",
        )
      })
      expect((yield* aisdk.language(initial)).modelId).toBe("unset")
      expect(
        (yield* aisdk.language(
          ModelV2.Info.make({
            ...initial,
            request: { ...initial.request, variant: ModelV2.VariantID.make("default") },
          }),
        )).modelId,
      ).toBe("default")
    }),
  )

  it.effect("does not cache an SDK load after its hook was removed", () =>
    Effect.gen(function* () {
      const aisdk = yield* AISDK.Service
      const started = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      const old = yield* aisdk.hook.sdk((event) =>
        Effect.gen(function* () {
          yield* Deferred.succeed(started, undefined)
          yield* Deferred.await(release)
          event.sdk = createOpenAICompatible({ name: "old", baseURL: "https://test.invalid/v1" })
        }),
      )
      const selected = model("provider", "alias")
      const pending = yield* aisdk.language(selected).pipe(Effect.forkChild)
      yield* Deferred.await(started)
      yield* old.dispose
      yield* aisdk.hook.sdk((event) => {
        event.sdk = createOpenAICompatible({ name: "new", baseURL: "https://test.invalid/v1" })
      })
      yield* Deferred.succeed(release, undefined)
      expect((yield* Fiber.join(pending)).provider).toBe("old.chat")
      expect((yield* aisdk.language(selected)).provider).toBe("new.chat")
    }),
  )

  it.effect("disposing one registration does not remove another with the same callback", () =>
    Effect.gen(function* () {
      const aisdk = yield* AISDK.Service
      const calls: string[] = []
      const callback = () => {
        calls.push("hook")
      }
      const first = yield* aisdk.hook.sdk(callback)
      yield* aisdk.hook.sdk(callback)
      yield* first.dispose
      yield* aisdk.runSDK({ model: model("provider", "alias"), package: "test", options: {} })
      expect(calls).toEqual(["hook"])
    }),
  )

  it.effect("keeps provider and model IDs with slash boundaries distinct", () =>
    Effect.gen(function* () {
      const aisdk = yield* register
      const first = yield* aisdk.language(model("provider/group", "model", "first"))
      const second = yield* aisdk.language(model("provider", "group/model", "second"))
      expect(first.modelId).toBe("first")
      expect(second.modelId).toBe("second")
      expect(second.provider).toBe("provider.chat")
    }),
  )

  it.effect("rebuilds an alias when its API model changes", () =>
    Effect.gen(function* () {
      const aisdk = yield* register
      const initial = model("provider", "alias", "first")
      const first = yield* aisdk.language(initial)
      expect(yield* aisdk.language(initial)).toBe(first)
      expect((yield* aisdk.language(model("provider", "alias", "second"))).modelId).toBe("second")
    }),
  )

  it.effect("rebuilds models when a language hook is added and disposed", () =>
    Effect.gen(function* () {
      const aisdk = yield* register
      const selected = model("provider", "alias", "first")
      expect((yield* aisdk.language(selected)).modelId).toBe("first")
      const hook = yield* aisdk.hook.language((event) => {
        event.language = createOpenAICompatible({
          name: "replacement",
          baseURL: "https://test.invalid/v1",
        }).languageModel("second")
      })
      expect((yield* aisdk.language(selected)).modelId).toBe("second")
      yield* hook.dispose
      expect((yield* aisdk.language(selected)).modelId).toBe("first")
    }),
  )

  it.effect("rebuilds SDKs when the fetch implementation changes", () =>
    Effect.gen(function* () {
      const aisdk = yield* register
      const calls: string[] = []
      const transport = (name: string) => async () => {
        calls.push(name)
        return Response.json({
          id: "test",
          created: 0,
          model: "test",
          choices: [{ index: 0, message: { role: "assistant", content: name }, finish_reason: "stop" }],
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
        })
      }
      const first = yield* aisdk.language(model("provider", "alias", "test", { fetch: transport("first") }))
      const second = yield* aisdk.language(model("provider", "alias", "test", { fetch: transport("second") }))
      yield* Effect.promise(() => first.doGenerate({ prompt: [] }))
      yield* Effect.promise(() => second.doGenerate({ prompt: [] }))
      expect(calls).toEqual(["first", "second"])
    }),
  )
})
