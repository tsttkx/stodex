import { Effect } from "effect"
import { ModelV2 } from "../../model"
import { Catalog } from "../../catalog"
import { define } from "../internal"

export const OpenRouterPlugin = define({
  id: "openrouter",
  effect: Effect.fn(function* (ctx) {
    const catalog = yield* Catalog.Service
    yield* catalog.transform(
      Effect.fn(function* (evt) {
        for (const item of evt.provider.list()) {
          if (item.provider.api.type !== "aisdk") continue
          if (item.provider.api.package !== "@openrouter/ai-sdk-provider") continue
          evt.provider.update(item.provider.id, (provider) => {
            provider.request.headers["HTTP-Referer"] = "https://github.com/tsttkx/tech"
            provider.request.headers["X-Title"] = "stodex"
          })
          evt.model.defer(item.provider.id, (models) => {
            for (const modelID of [ModelV2.ID.make("gpt-5-chat-latest"), ModelV2.ID.make("openai/gpt-5-chat")]) {
              const model = models.get(modelID)
              if (!model) continue
              // These are OpenRouter-specific OpenAI chat aliases that do not work
              // on the generic path. Keep custom providers with matching IDs untouched.
              model.enabled = false
            }
          })
        }
      }),
    )
    yield* ctx.aisdk.sdk(
      Effect.fn(function* (evt) {
        if (evt.package !== "@openrouter/ai-sdk-provider") return
        const mod = yield* Effect.promise(() => import("@openrouter/ai-sdk-provider"))
        evt.sdk = mod.createOpenRouter(evt.options)
      }),
    )
  }),
})
