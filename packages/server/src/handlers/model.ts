import { Catalog } from "@stodex-ai/core/catalog"
import { Effect } from "effect"
import { HttpApiBuilder } from "effect/unstable/httpapi"
import { Api } from "../api"
import { response } from "../location"
import { noStoreCredentialResponse, publicProviderSettings } from "../credential-response"

export const ModelHandler = HttpApiBuilder.group(Api, "server.model", (handlers) =>
  Effect.gen(function* () {
    return handlers.handle(
      "model.list",
      Effect.fn(function* () {
        yield* noStoreCredentialResponse
        const catalog = yield* Catalog.Service
        const available = catalog.model.available().pipe(Effect.map((models) => models.map((model) => ({
          ...model,
          api: model.api.settings ? { ...model.api, settings: publicProviderSettings(model.api.settings) } : model.api,
          request: { headers: {}, body: publicProviderSettings(model.request.body) },
        }))))
        return yield* response(available)
      }),
    )
  }),
)
