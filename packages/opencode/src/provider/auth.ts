import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { KeyedMutex } from "@opencode-ai/core/effect/keyed-mutex"
import type { AuthOAuthResult, Hooks } from "@opencode-ai/plugin"
import { serviceUse } from "@opencode-ai/core/effect/service-use"
import { Auth } from "@/auth"
import { InstanceState } from "@/effect/instance-state"
import { optional } from "@opencode-ai/core/schema"
import { Plugin } from "../plugin"
import { ProviderV2 } from "@opencode-ai/core/provider"
import { Array as Arr, Effect, Exit, Layer, Record, Result, Context, Schema } from "effect"

const When = Schema.Struct({
  key: Schema.String,
  op: Schema.Literals(["eq", "neq"]),
  value: Schema.String,
})

const TextPrompt = Schema.Struct({
  type: Schema.Literal("text"),
  key: Schema.String,
  message: Schema.String,
  placeholder: optional(Schema.String),
  when: optional(When),
})

const SelectOption = Schema.Struct({
  label: Schema.String,
  value: Schema.String,
  hint: optional(Schema.String),
})

const SelectPrompt = Schema.Struct({
  type: Schema.Literal("select"),
  key: Schema.String,
  message: Schema.String,
  options: Schema.Array(SelectOption),
  when: optional(When),
})

const Prompt = Schema.Union([TextPrompt, SelectPrompt])

export class Method extends Schema.Class<Method>("ProviderAuthMethod")({
  type: Schema.Literals(["oauth", "api"]),
  label: Schema.String,
  prompts: optional(Schema.Array(Prompt)),
}) {}

export const Methods = Schema.Record(Schema.String, Schema.Array(Method))
export type Methods = typeof Methods.Type

export class Authorization extends Schema.Class<Authorization>("ProviderAuthAuthorization")({
  url: Schema.String,
  method: Schema.Literals(["auto", "code"]),
  instructions: Schema.String,
}) {}

export const AuthorizeInput = Schema.Struct({
  method: Schema.Finite.annotate({ description: "Auth method index" }),
  inputs: Schema.optional(Schema.Record(Schema.String, Schema.String)).annotate({ description: "Prompt inputs" }),
})
export type AuthorizeInput = Schema.Schema.Type<typeof AuthorizeInput>

export const CallbackInput = Schema.Struct({
  method: Schema.Finite.annotate({ description: "Auth method index" }),
  code: Schema.optional(Schema.String).annotate({ description: "OAuth authorization code" }),
})
export type CallbackInput = Schema.Schema.Type<typeof CallbackInput>

export class OauthMissing extends Schema.TaggedErrorClass<OauthMissing>()("ProviderAuthOauthMissing", {
  providerID: ProviderV2.ID,
}) {}

export class OauthCodeMissing extends Schema.TaggedErrorClass<OauthCodeMissing>()("ProviderAuthOauthCodeMissing", {
  providerID: ProviderV2.ID,
}) {}

export class OauthCallbackFailed extends Schema.TaggedErrorClass<OauthCallbackFailed>()(
  "ProviderAuthOauthCallbackFailed",
  {},
) {}

export class ValidationFailed extends Schema.TaggedErrorClass<ValidationFailed>()("ProviderAuthValidationFailed", {
  field: Schema.String,
  message: Schema.String,
}) {}

export type Error = Auth.AuthError | OauthMissing | OauthCodeMissing | OauthCallbackFailed | ValidationFailed

export interface Interface {
  readonly methods: () => Effect.Effect<Methods>
  readonly authorize: (
    input: {
      providerID: ProviderV2.ID
    } & AuthorizeInput,
  ) => Effect.Effect<Authorization | undefined, Error>
  readonly callback: (input: { providerID: ProviderV2.ID } & CallbackInput) => Effect.Effect<void, Error>
}

interface Attempt {
  method: number
  plugins: Hooks[]
  result?: AuthOAuthResult
  running: boolean
}

interface State {
  pending: Map<ProviderV2.ID, Attempt>
  mutations: KeyedMutex.KeyedMutex<ProviderV2.ID>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/ProviderAuth") {}

export const use = serviceUse(Service)

const layer: Layer.Layer<Service, never, Auth.Service | Plugin.Service> = Layer.effect(
  Service,
  Effect.gen(function* () {
    const auth = yield* Auth.Service
    const plugin = yield* Plugin.Service
    const state = yield* InstanceState.make<State>(
      Effect.fn("ProviderAuth.state")(function* () {
        const pending = new Map<ProviderV2.ID, Attempt>()
        yield* Effect.addFinalizer(() => Effect.sync(() => pending.clear()))
        return {
          pending,
          mutations: KeyedMutex.makeUnsafe<ProviderV2.ID>(),
        }
      }),
    )

    const decode = Schema.decodeUnknownSync(Methods)
    const methods = Effect.fn("ProviderAuth.methods")(function* () {
      const hooks = authHooks(yield* plugin.list())
      return decode(
        Record.map(hooks, (item) =>
          item.methods.map((method) => ({
            type: method.type,
            label: method.label,
            ...(method.prompts && {
              prompts: method.prompts.map((prompt) => {
                if (prompt.type === "select") {
                  return {
                    type: "select" as const,
                    key: prompt.key,
                    message: prompt.message,
                    options: prompt.options,
                    ...(prompt.when && { when: prompt.when }),
                  }
                }
                return {
                  type: "text" as const,
                  key: prompt.key,
                  message: prompt.message,
                  ...(prompt.placeholder && { placeholder: prompt.placeholder }),
                  ...(prompt.when && { when: prompt.when }),
                }
              }),
            }),
          })),
        ),
      )
    })

    const authorize = Effect.fn("ProviderAuth.authorize")(function* (
      input: { providerID: ProviderV2.ID } & AuthorizeInput,
    ) {
      const current = yield* InstanceState.get(state)
      const plugins = yield* plugin.list()
      const hooks = authHooks(plugins)
      const hook = Object.hasOwn(hooks, input.providerID) ? hooks[input.providerID] : undefined
      if (!hook)
        return yield* new ValidationFailed({ field: "providerID", message: "Provider has no authentication methods" })
      const method = Number.isInteger(input.method) && input.method >= 0 ? hook.methods[input.method] : undefined
      if (!method) return yield* new ValidationFailed({ field: "method", message: "Unknown authentication method" })
      if (method.type !== "oauth") {
        yield* Effect.gen(function* () {
          if ((yield* plugin.list()) !== plugins)
            yield* new ValidationFailed({ field: "method", message: "Authentication methods changed" })
          current.pending.delete(input.providerID)
        }).pipe(current.mutations.withLock(input.providerID))
        return
      }

      if (method.prompts && input.inputs) {
        for (const prompt of method.prompts) {
          if (prompt.type === "text" && prompt.validate && input.inputs[prompt.key] !== undefined) {
            const error = prompt.validate(input.inputs[prompt.key])
            if (error) return yield* new ValidationFailed({ field: prompt.key, message: error })
          }
        }
      }

      const attempt: Attempt = { method: input.method, plugins, running: false }
      return yield* Effect.gen(function* () {
        // Register before the asynchronous plugin call so older responses cannot replace this attempt.
        yield* Effect.gen(function* () {
          if ((yield* plugin.list()) !== plugins)
            yield* new ValidationFailed({ field: "method", message: "Authentication methods changed" })
          current.pending.set(input.providerID, attempt)
        }).pipe(current.mutations.withLock(input.providerID))
        const result = yield* Effect.tryPromise({
          try: () => method.authorize(input.inputs),
          catch: () => new ValidationFailed({ field: "method", message: "Authentication authorization failed" }),
        })
        const latest = yield* plugin.list()
        if (latest !== plugins || current.pending.get(input.providerID) !== attempt)
          return yield* new ValidationFailed({
            field: "method",
            message: "Authentication authorization was superseded",
          })
        attempt.result = result
        return { url: result.url, method: result.method, instructions: result.instructions }
      }).pipe(
        Effect.onExit((exit) =>
          Effect.sync(() => {
            if (Exit.isFailure(exit) && current.pending.get(input.providerID) === attempt)
              current.pending.delete(input.providerID)
          }).pipe(current.mutations.withLock(input.providerID)),
        ),
      )
    })

    const callback = Effect.fn("ProviderAuth.callback")(function* (
      input: { providerID: ProviderV2.ID } & CallbackInput,
    ) {
      const current = yield* InstanceState.get(state)
      const attempt = current.pending.get(input.providerID)
      const match = attempt?.result
      if (!attempt || !match) return yield* new OauthMissing({ providerID: input.providerID })
      const plugins = yield* plugin.list()
      if (plugins !== attempt.plugins || current.pending.get(input.providerID) !== attempt) {
        yield* Effect.sync(() => {
          if (current.pending.get(input.providerID) === attempt) current.pending.delete(input.providerID)
        }).pipe(current.mutations.withLock(input.providerID))
        return yield* new OauthMissing({ providerID: input.providerID })
      }
      if (input.method !== attempt.method)
        return yield* new ValidationFailed({
          field: "method",
          message: "Authentication method does not match authorization",
        })
      if (match.method === "code" && !input.code) {
        return yield* new OauthCodeMissing({ providerID: input.providerID })
      }

      return yield* Effect.acquireUseRelease(
        Effect.gen(function* () {
          if (attempt.running) return yield* new OauthCallbackFailed({})
          attempt.running = true
        }),
        () =>
          Effect.gen(function* () {
            const result = yield* Effect.tryPromise({
              try: (signal) => (match.method === "code" ? match.callback(input.code!) : match.callback(signal)),
              catch: () => new OauthCallbackFailed({}),
            })
            if (!result || result.type !== "success") return yield* new OauthCallbackFailed({})

            // Keep ownership validation and credential persistence atomic with respect to reauthorization.
            yield* Effect.gen(function* () {
              // Reload replaces this array even when a plugin reuses its hook object.
              const latest = yield* plugin.list()
              if (latest !== attempt.plugins || current.pending.get(input.providerID) !== attempt) {
                if (current.pending.get(input.providerID) === attempt) current.pending.delete(input.providerID)
                return yield* new OauthMissing({ providerID: input.providerID })
              }
              if ("key" in result) {
                yield* auth.set(input.providerID, {
                  type: "api",
                  key: result.key,
                  ...(result.metadata ? { metadata: result.metadata } : {}),
                })
              }
              if ("refresh" in result) {
                const { type: _, provider: __, refresh, access, expires, ...extra } = result
                yield* auth.set(input.providerID, { type: "oauth", access, refresh, expires, ...extra })
              }
              current.pending.delete(input.providerID)
            }).pipe(current.mutations.withLock(input.providerID))
          }),
        (_, exit) =>
          Effect.sync(() => {
            attempt.running = false
            if (Exit.hasInterrupts(exit) && current.pending.get(input.providerID) === attempt)
              current.pending.delete(input.providerID)
          }).pipe(current.mutations.withLock(input.providerID)),
      )
    })

    return Service.of({ methods, authorize, callback })
  }),
)

function authHooks(plugins: Hooks[]) {
  return Record.fromEntries(
    Arr.filterMap(plugins, (item) =>
      item.auth?.provider !== undefined
        ? Result.succeed([ProviderV2.ID.make(item.auth.provider), item.auth] as const)
        : Result.failVoid,
    ),
  )
}

export const node = LayerNode.make({ service: Service, layer: layer, deps: [Auth.node, Plugin.node] })

export * as ProviderAuth from "./auth"
