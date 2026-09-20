export * as SessionPlugin from "./session"

import type { SessionHookSpec, SessionHooks } from "@opencode-ai/plugin/v2/effect"
import {
  GenerationOptions,
  HttpOptions,
  LLM,
  type LLMRequest,
  Model,
  SystemPart,
  mergeGenerationOptions,
  mergeHttpOptions,
  mergeProviderOptions,
} from "@opencode-ai/llm"
import { Context, Effect, Layer, Scope } from "effect"
import { makeGlobalNode } from "../effect/app-node"
import { Location } from "../location"
import type { DeepMutable } from "../schema"

type Callback<Event> = (event: Event) => Effect.Effect<void> | void

export interface Bound {
  readonly hook: SessionHooks
  readonly runMessage: (event: SessionHookSpec["message"]) => Effect.Effect<SessionHookSpec["message"]>
  readonly transformRequest: (input: {
    readonly sessionID: string
    readonly agent: string
    readonly variant?: string
    readonly message: SessionHookSpec["params"]["message"]
    readonly request: LLMRequest
  }) => Effect.Effect<LLMRequest>
}

export interface Interface {
  readonly at: (location: Location.Ref) => Bound
}

export class Service extends Context.Service<Service, Interface>()("@opencode/v2/Plugin/Session") {}

type HookState = {
  message: Callback<SessionHookSpec["message"]>[]
  messages: Callback<SessionHookSpec["messages"]>[]
  system: Callback<SessionHookSpec["system"]>[]
  params: Callback<SessionHookSpec["params"]>[]
  headers: Callback<SessionHookSpec["headers"]>[]
}

export const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const states = new Map<string, HookState>()

    const run = Effect.fnUntraced(function* <Event>(hooks: ReadonlyArray<Callback<Event>>, event: Event) {
      for (const hook of hooks) {
        const result = hook(event)
        if (Effect.isEffect(result)) yield* result
      }
      return event
    })

    return Service.of({
      at: (location) => {
        const key = JSON.stringify([location.workspaceID ?? null, location.directory])
        const ensure = () => {
          const existing = states.get(key)
          if (existing) return existing
          const created: HookState = { message: [], messages: [], system: [], params: [], headers: [] }
          states.set(key, created)
          return created
        }
        const cleanup = () => {
          const state = states.get(key)
          if (!state) return
          if (state.message.length || state.messages.length || state.system.length || state.params.length || state.headers.length)
            return
          states.delete(key)
        }
        const register = <Event>(
          hooks: () => Callback<Event>[],
          update: (hooks: Callback<Event>[]) => void,
        ) =>
          Effect.fn("SessionPlugin.hook")(function* (callback: Callback<Event>) {
            const scope = yield* Scope.Scope
            let active = true
            const registered = (event: Event) => callback(event)
            update([...hooks(), registered])
            const dispose = Effect.sync(() => {
              if (!active) return
              active = false
              update(hooks().filter((item) => item !== registered))
              cleanup()
            })
            yield* Scope.addFinalizer(scope, dispose)
            return { dispose }
          })
        const hook = {
          message: register(
            () => ensure().message,
            (next) => (ensure().message = next),
          ),
          messages: register(
            () => ensure().messages,
            (next) => (ensure().messages = next),
          ),
          system: register(
            () => ensure().system,
            (next) => (ensure().system = next),
          ),
          params: register(
            () => ensure().params,
            (next) => (ensure().params = next),
          ),
          headers: register(
            () => ensure().headers,
            (next) => (ensure().headers = next),
          ),
        } satisfies SessionHooks

        return {
          hook,
          runMessage: (event) => run(states.get(key)?.message ?? [], event),
          transformRequest: Effect.fn("SessionPlugin.transformRequest")(function* (input) {
        const active = states.get(key)
        if (
          !active ||
          (active.messages.length === 0 &&
            active.system.length === 0 &&
            active.params.length === 0 &&
            active.headers.length === 0)
        )
          return input.request

        const model = input.request.model
        const context = {
          sessionID: input.sessionID,
          agent: input.agent,
          model: {
            id: model.id,
            providerID: model.provider,
            variant: input.variant,
            protocol: model.route.protocol,
          },
          message: input.message,
        }
        const messages =
          active.messages.length === 0
            ? undefined
            : yield* Effect.gen(function* () {
                const output = [...input.request.messages] as DeepMutable<typeof input.request.messages>
                yield* run(active.messages, { ...context, messages: output })
                return output
              })
        const system =
          active.system.length === 0
            ? undefined
            : yield* Effect.gen(function* () {
                const original = input.request.system
                const output = original.map((part) => part.text)
                const header = output[0]
                yield* run(active.system, { ...context, system: output })
                if (output.length === original.length && output.every((text, index) => text === original[index]?.text))
                  return original
                if (output.length > 2 && output[0] === header) {
                  const rest = output.slice(1)
                  output.length = 0
                  if (header !== undefined) output.push(header)
                  output.push(rest.join("\n"))
                }
                return output.map((text, index) =>
                  original[index]?.text === text ? original[index] : SystemPart.make(text),
                )
              })
        const params =
          active.params.length === 0
            ? undefined
            : yield* Effect.gen(function* () {
                const generation = mergeGenerationOptions(
                  model.route.defaults.generation,
                  model.defaults?.generation,
                  input.request.generation,
                )
                const providerOptions = mergeProviderOptions(
                  model.route.defaults.providerOptions,
                  model.defaults?.providerOptions,
                  input.request.providerOptions,
                )
                const optionKey = providerOptionKey(model)
                const output = {
                  ...context,
                  temperature: generation?.temperature,
                  topP: generation?.topP,
                  topK: generation?.topK,
                  maxOutputTokens: generation?.maxTokens,
                  options: { ...(providerOptions?.[optionKey] ?? {}) },
                }
                yield* run(active.params, output)
                return {
                  model: Model.update(model, {
                    route: {
                      ...model.route,
                      defaults: {
                        ...model.route.defaults,
                        generation: undefined,
                        providerOptions: undefined,
                      },
                    },
                    defaults: model.defaults
                      ? {
                          ...model.defaults,
                          generation: undefined,
                          providerOptions: undefined,
                        }
                      : undefined,
                  }),
                  generation: new GenerationOptions({
                    ...generation,
                    temperature: output.temperature,
                    topP: output.topP,
                    topK: output.topK,
                    maxTokens: output.maxOutputTokens,
                  }),
                  providerOptions: {
                    ...providerOptions,
                    [optionKey]: output.options,
                  },
                }
              })
        const headers =
          active.headers.length === 0
            ? undefined
            : yield* Effect.gen(function* () {
                const output = { ...context, headers: {} }
                yield* run(active.headers, output)
                return mergeHttpOptions(input.request.http, new HttpOptions({ headers: output.headers }))
              })

        return LLM.updateRequest(input.request, {
          ...(messages === undefined ? {} : { messages }),
          ...(system === undefined ? {} : { system }),
          ...(params === undefined ? {} : params),
          ...(headers === undefined ? {} : { http: headers }),
        })
          }),
        }
      },
    })
  }),
)

const providerOptionKey = (model: Model) => {
  if (model.route.protocol === "anthropic-messages") return "anthropic"
  if (model.route.protocol === "gemini") return "google"
  if (model.route.protocol === "bedrock-converse") return "bedrock"
  if (model.route.protocol === "openai-chat" || model.route.protocol === "openai-responses") return "openai"
  return model.provider
}

export const node = makeGlobalNode({ service: Service, layer, deps: [] })
