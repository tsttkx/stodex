import { Cause, Context, Effect, Stream } from "effect"
import type { Scope } from "effect"
import { LLMError, LLMEvent } from "../schema"
import type { LLMRequest, ProviderErrorEvent } from "../schema"

/** Host policy, deliberately separate from provider request bodies. */
export interface Policy {
  readonly max?: number
  readonly group?: string
}

export interface Target {
  readonly url: string
  readonly headers: Readonly<Record<string, string>>
}

export type Outcome =
  | { readonly type: "success" | "cancelled" }
  | { readonly type: "error"; readonly error: LLMError | ProviderErrorEvent }

export interface Permit {
  readonly finish: (outcome: Outcome) => Effect.Effect<void>
}

export interface Interface {
  readonly acquire: (
    input: Target & {
      readonly policy?: Policy
      readonly querySource?: string
      readonly priority?: "foreground" | "background"
    },
  ) => Effect.Effect<Permit, LLMError, Scope.Scope>
}

export class Service extends Context.Service<Service, Interface>()("@stodex/LLM/RequestAdmission") {}
export const Priority = Context.Reference<"foreground" | "background" | undefined>("@stodex/LLM/RequestPriority", {
  defaultValue: () => undefined,
})

/** One permit per attempt; the nested transport scope closes before it is released. */
export function stream(
  source: Stream.Stream<LLMEvent, LLMError>,
  target: Target | undefined,
  request: LLMRequest,
  admission: Interface | undefined,
) {
  if (!admission || !target) return source
  return Stream.scoped(
    Stream.unwrap(
      Effect.gen(function* () {
        const priority = yield* Priority
        const permit = yield* admission.acquire({
          ...target,
          policy: request.http?.concurrency,
          querySource: request.querySource,
          priority,
        })
        const result: { outcome: Outcome } = { outcome: { type: "cancelled" } }
        yield* Effect.addFinalizer(() => permit.finish(result.outcome))
        return source.pipe(
          Stream.tap((event) =>
            Effect.sync(() => {
              if (LLMEvent.is.providerError(event)) result.outcome = { type: "error", error: event }
              if (event.type === "finish" && result.outcome.type !== "error") result.outcome = { type: "success" }
            }),
          ),
          Stream.catchCause((cause) => {
            const error = cause.reasons.find(Cause.isFailReason)?.error
            if (error instanceof LLMError) result.outcome = { type: "error", error }
            return Stream.failCause(cause)
          }),
        )
      }),
    ),
  )
}

export * as RequestAdmission from "./admission"
