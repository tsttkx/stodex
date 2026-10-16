import { Cause, Context, Data, Effect, Exit, Stream } from "effect"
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
  /** Maintenance only: close this attempt and requeue without publishing partial output. */
  readonly preempt?: Effect.Effect<void, LLMError>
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

class RequestYielded extends Data.TaggedError("RequestYielded") {}

/** One permit per attempt; the nested transport scope closes before it is released. */
export function stream(
  source: () => Stream.Stream<LLMEvent, LLMError>,
  target: Target | undefined,
  request: LLMRequest,
  admission: Interface | undefined,
): Stream.Stream<LLMEvent, LLMError> {
  if (!admission || !target) return source()
  const attempt = (): Stream.Stream<LLMEvent, LLMError> =>
    Stream.scoped(
      Stream.unwrap(
        Effect.gen(function* () {
          const priority = yield* Priority
          const permit = yield* admission.acquire({
            ...target,
            policy: request.http?.concurrency,
            querySource: request.querySource,
            priority,
          })
          const result: { outcome: Outcome; released: boolean } = { outcome: { type: "cancelled" }, released: false }
          const release = Effect.suspend(() => {
            if (result.released) return Effect.void
            result.released = true
            return permit.finish(result.outcome)
          }).pipe(Effect.uninterruptible)
          yield* Effect.addFinalizer(() => release)
          const observed = source().pipe(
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
          if (!permit.preempt) return observed
          // No partial maintenance output reaches tool execution. A yielded turn
          // can therefore restart without replaying any already published tools.
          const events: LLMEvent[] = []
          const completed = yield* Effect.raceFirst(
            observed.pipe(
              Stream.runForEach((event) =>
                Effect.sync(() => {
                  events.push(event)
                }),
              ),
              Effect.exit,
            ),
            permit.preempt.pipe(
              Effect.tap(() =>
                Effect.sync(() => {
                  result.outcome = { type: "cancelled" }
                }),
              ),
              Effect.andThen(Effect.fail(new RequestYielded())),
            ),
          )
          // The transport is closed. Publishing buffered tools may itself need a
          // foreground provider call, so it must not retain this provider slot.
          yield* release
          // Preserve useful-output retry protection on actual provider failures.
          return Exit.isFailure(completed)
            ? Stream.concat(Stream.fromIterable(events), Stream.failCause(completed.cause))
            : Stream.fromIterable(events)
        }),
      ),
    ).pipe(Stream.catchTag("RequestYielded", attempt))
  return attempt()
}

export * as RequestAdmission from "./admission"
