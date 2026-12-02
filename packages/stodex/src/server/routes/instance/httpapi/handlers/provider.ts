import { ProviderAuth } from "@/provider/auth"
import { Provider } from "@/provider/provider"

import { Effect, Schema } from "effect"
import { HttpServerRequest, HttpServerResponse } from "effect/unstable/http"
import { HttpApiBuilder } from "effect/unstable/httpapi"
import { InstanceHttpApi } from "../runtime-api"
import { DiscoverProvider, ProviderAuthApiError } from "../groups/provider"
import { ModelDiscovery } from "@stodex-ai/core/model-discovery"
import { ConfigModelAPI } from "@stodex-ai/core/config/model-api"
import { Config } from "@/config/config"
import { ProviderV2 } from "@stodex-ai/core/provider"
import { noStoreCredentialResponse } from "@stodex-ai/server/credential-response"

function mapProviderAuthError<A, R>(self: Effect.Effect<A, ProviderAuth.Error, R>) {
  return self.pipe(
    Effect.mapError((error) => {
      if (error instanceof ProviderAuth.OauthMissing) {
        return new ProviderAuthApiError({ name: error._tag, data: { providerID: error.providerID } })
      }
      if (error instanceof ProviderAuth.OauthCodeMissing) {
        return new ProviderAuthApiError({ name: error._tag, data: { providerID: error.providerID } })
      }
      if (error instanceof ProviderAuth.OauthCallbackFailed) {
        return new ProviderAuthApiError({ name: error._tag, data: {} })
      }
      if (error instanceof ProviderAuth.ValidationFailed) {
        return new ProviderAuthApiError({ name: error._tag, data: { field: error.field, message: error.message } })
      }
      return new ProviderAuthApiError({ name: "BadRequest", data: {} })
    }),
  )
}

export const providerHandlers = HttpApiBuilder.group(InstanceHttpApi, "provider", (handlers) =>
  Effect.gen(function* () {
    const provider = yield* Provider.Service
    const svc = yield* ProviderAuth.Service
    const discovery = yield* ModelDiscovery.Service
    const config = yield* Config.Service

    const discover = Effect.fn("ProviderHttpApi.discover")(function* (ctx: { payload: typeof DiscoverProvider.Type }) {
      yield* noStoreCredentialResponse
      const input = ctx.payload
      const bad = (message: string) => new ProviderAuthApiError({ name: "BadRequest", data: { message } })
      if (input.providerID && input.headers)
        return yield* bad("Custom headers can only be supplied for a new connection.")
      const configs = input.providerID ? yield* config.getGlobal() : undefined
      const saved = input.providerID ? configs?.provider?.[input.providerID] : undefined
      const legacy = configs?.models?.find(item => ConfigModelAPI.providerID(item) === input.providerID)
      const active = input.providerID ? (yield* provider.list())[input.providerID] : undefined
      const sample = Object.values(active?.models ?? {})[0]
      const configuredBase = saved?.options?.baseURL ?? saved?.api
      const activeBase = active?.options.baseURL ?? sample?.api.url
      const savedBase = legacy?.baseUrl ?? configuredBase ?? activeBase
      const baseUrl = input.baseURL ?? savedBase
      const url = typeof baseUrl === "string" ? URL.parse(baseUrl) : null
      if (!url || !["https:", "http:"].includes(url.protocol) || url.username || url.password || url.hash || url.search)
        return yield* Effect.fail(bad("Enter a valid provider Base URL."))
      const matchesOrigin = (base: unknown) => typeof base === "string" && URL.parse(base)?.origin === url.origin
      const sameOrigin = matchesOrigin(savedBase)
      const suppliedKey = input.apiKey?.trim()
      if (input.providerID && !sameOrigin && !suppliedKey)
        return yield* bad("Enter a new API key for the changed provider Base URL.")
      const npm = saved?.npm ?? sample?.api.npm
      const apiFormat = input.apiFormat ?? legacy?.apiFormat ?? (npm === "@ai-sdk/anthropic" ? "anthropic_messages" : "openai_chat")
      // Older profiles may define the same ID at different origins in the two configuration formats.
      const options = sameOrigin && matchesOrigin(configuredBase ?? savedBase) ? saved?.options : undefined
      const connected = sameOrigin && matchesOrigin(activeBase ?? savedBase) ? active : undefined
      const storedKey = [sameOrigin ? legacy?.apiKey : undefined, options?.apiKey, connected?.options.apiKey, connected?.key]
        .find((value): value is string => typeof value === "string" && !!value.trim())
      const custom = input.headers ?? options?.headers ?? connected?.options.headers
      const headers = Object.fromEntries(Object.entries(custom ?? {}).filter((pair): pair is [string, string] =>
        typeof pair[1] === "string" && !(suppliedKey && ["authorization", "x-api-key"].includes(pair[0].toLowerCase())),
      ))
      return yield* discovery.list({ baseUrl: url.href, apiKey: suppliedKey || storedKey?.trim() || "", apiFormat, model: "", headers })
        .pipe(Effect.mapError(error => bad(error.message)))
    })

    const list = Effect.fn("ProviderHttpApi.list")(function* () {
      yield* noStoreCredentialResponse
      const providers = yield* provider.list()
      return {
        all: Object.values(providers).map(Provider.toPublicInfo),
        default: Provider.defaultModelIDs(providers),
        connected: Object.keys(providers),
      }
    })

    const auth = Effect.fn("ProviderHttpApi.auth")(function* () {
      return yield* svc.methods()
    })

    const authorize = Effect.fn("ProviderHttpApi.authorize")(function* (ctx: {
      params: { providerID: ProviderV2.ID }
      payload: ProviderAuth.AuthorizeInput
    }) {
      return yield* mapProviderAuthError(
        svc.authorize({
          providerID: ctx.params.providerID,
          method: ctx.payload.method,
          inputs: ctx.payload.inputs,
        }),
      )
    })

    const authorizeRaw = Effect.fn("ProviderHttpApi.authorizeRaw")(function* (ctx: {
      params: { providerID: ProviderV2.ID }
      request: HttpServerRequest.HttpServerRequest
    }) {
      const body = yield* Effect.orDie(ctx.request.text)
      const payload = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(ProviderAuth.AuthorizeInput))(body).pipe(
        Effect.mapError(() => new ProviderAuthApiError({ name: "BadRequest", data: {} })),
      )
      // Match legacy route behavior: when authorize() resolves without a
      // result (e.g. no further redirect), serialize as JSON `null` instead
      // of an empty body so clients can `.json()` parse the response.
      const result = yield* authorize({ params: ctx.params, payload })
      return HttpServerResponse.jsonUnsafe(result ?? null)
    })

    const callback = Effect.fn("ProviderHttpApi.callback")(function* (ctx: {
      params: { providerID: ProviderV2.ID }
      payload: ProviderAuth.CallbackInput
    }) {
      yield* mapProviderAuthError(
        svc.callback({
          providerID: ctx.params.providerID,
          method: ctx.payload.method,
          code: ctx.payload.code,
        }),
      )
      return true
    })

    return handlers
      .handle("list", list)
      .handle("discover", discover)
      .handle("auth", auth)
      .handleRaw("authorize", authorizeRaw)
      .handle("callback", callback)
  }),
)
