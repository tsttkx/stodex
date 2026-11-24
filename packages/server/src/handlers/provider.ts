import { Catalog } from "@stodex-ai/core/catalog"
import { ProviderV2 } from "@stodex-ai/core/provider"
import { Effect } from "effect"
import { HttpApiBuilder } from "effect/unstable/httpapi"
import { Api } from "../api"
import { ProviderNotFoundError } from "@stodex-ai/protocol/errors"
import { response } from "../location"
import { noStoreCredentialResponse, publicProviderSettings } from "../credential-response"

function publicProvider(provider: ProviderV2.Info): ProviderV2.Info {
  return {
    ...provider,
    api: provider.api.settings ? { ...provider.api, settings: publicProviderSettings(provider.api.settings) } : provider.api,
    request: { headers: {}, body: publicProviderSettings(provider.request.body) },
  }
}

export const ProviderHandler = HttpApiBuilder.group(Api, "server.provider", (handlers) =>
  Effect.gen(function* () {
    return handlers
      .handle(
        "provider.list",
        Effect.fn(function* () {
          yield* noStoreCredentialResponse
          const catalog = yield* Catalog.Service
          return yield* response(catalog.provider.available().pipe(Effect.map((providers) => providers.map(publicProvider))))
        }),
      )
      .handle(
        "provider.get",
        Effect.fn(function* (ctx) {
          yield* noStoreCredentialResponse
          const catalog = yield* Catalog.Service
          const provider = yield* catalog.provider.get(ctx.params.providerID)
          if (!provider)
            return yield* new ProviderNotFoundError({
              providerID: ctx.params.providerID,
              message: `Provider not found: ${ctx.params.providerID}`,
            })
          return yield* response(Effect.succeed(publicProvider(provider)))
        }),
      )
  }),
)
