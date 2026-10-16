import { APICallError, type LanguageModelMiddleware } from "ai"
import type { LanguageModelV3StreamPart } from "@ai-sdk/provider"
import { Effect, Exit, Fiber, Scope } from "effect"
import { LLMError, RateLimitReason, UnknownProviderReason } from "@stodex-ai/llm"
import { RequestCapacity } from "@stodex-ai/core/llm/request-capacity"
import type { RequestAdmission } from "@stodex-ai/llm/route"
import type { EffectBridge } from "@/effect/bridge"
import { ProviderAdmission } from "@/provider/request-admission"

const yielded = Symbol("foreground request waiting")

export function middleware(input: {
  admission: RequestAdmission.Interface
  bridge: EffectBridge.Shape
  scope: Scope.Scope
  abort: AbortSignal
  policy?: RequestAdmission.Policy
  priority?: "foreground" | "background"
  preemptible: boolean
}): LanguageModelMiddleware {
  return {
    specificationVersion: "v3",
    async wrapStream({ doStream, params }) {
      const includeRawChunks = params.includeRawChunks
      // Some SDKs reduce a provider error to its message and discard its code.
      // Inspect their raw frames internally so concurrency signals survive.
      params.includeRawChunks = true
      while (true) {
        input.abort.throwIfAborted()
        const scope = await input.bridge.promise(Scope.fork(input.scope))
        const ctrl = new AbortController()
        const aborted = Promise.withResolvers<never>()
        // A provider may return after cancellation, or never return at all.
        void aborted.promise.catch(() => undefined)
        const abort = () => ctrl.abort(input.abort.reason)
        const onAbort = () => aborted.reject(ctrl.signal.reason)
        ctrl.signal.addEventListener("abort", onAbort, { once: true })
        input.abort.addEventListener("abort", abort, { once: true })
        if (input.abort.aborted) abort()
        const state: {
          permit?: RequestAdmission.Permit
          reader?: ReadableStreamDefaultReader<LanguageModelV3StreamPart>
          outcome: RequestAdmission.Outcome
          closing?: Promise<void>
          admission?: Promise<void>
        } = { outcome: { type: "cancelled" } }
        await input.bridge.promise(
          Scope.addFinalizer(
            scope,
            Effect.promise(async () => {
              ctrl.abort()
              input.abort.removeEventListener("abort", abort)
              ctrl.signal.removeEventListener("abort", onAbort)
              // Abort closes fetch first. A custom provider's cancel hook must not
              // indefinitely retain a reservation after its owner has stopped.
              void state.reader?.cancel(ctrl.signal.reason).catch(() => undefined)
            }),
          ),
        )
        const finish = (outcome: RequestAdmission.Outcome) => {
          if (state.closing) return state.closing
          state.outcome = outcome
          state.closing = input.bridge.promise(Scope.close(scope, Exit.void).pipe(Effect.uninterruptible))
          return state.closing
        }
        const admit = (target: RequestAdmission.Target) => {
          if (state.admission) return state.admission
          state.admission = input.bridge.promise(
            Effect.gen(function* () {
              const fiber = yield* input.admission
                .acquire({ ...target, policy: input.policy, priority: input.priority })
                .pipe(Effect.provideService(Scope.Scope, scope), Effect.forkIn(scope))
              const permit = yield* Fiber.join(fiber)
              state.permit = permit
              // Registered after acquire: record the outcome before the permit's
              // scope finalizer removes its durable ticket.
              yield* Scope.addFinalizer(
                scope,
                Effect.suspend(() => {
                  ctrl.abort()
                  void state.reader?.cancel(ctrl.signal.reason).catch(() => undefined)
                  return permit.finish(state.outcome)
                }),
              )
              if (permit.preempt && input.preemptible) {
                yield* permit.preempt.pipe(
                  Effect.tap(() => Effect.sync(() => ctrl.abort(yielded))),
                  Effect.catchCause(() => Effect.sync(() => ctrl.abort(new Error("Request admission failed")))),
                  Effect.forkIn(scope),
                )
              }
            }),
          )
          return state.admission.then(() => ctrl.signal.throwIfAborted())
        }
        const buffered: LanguageModelV3StreamPart[] = []
        try {
          ctrl.signal.throwIfAborted()
          params.abortSignal = ctrl.signal
          const pending = ProviderAdmission.run(admit, doStream).then((result) => {
            if (!ctrl.signal.aborted) return result
            void result.stream.cancel(ctrl.signal.reason).catch(() => undefined)
            ctrl.signal.throwIfAborted()
            return result
          })
          const result = await Promise.race([pending, aborted.promise])
          const reader = result.stream.getReader()
          state.reader = reader
          const read = async () => {
            while (true) {
              const part = await Promise.race([reader.read(), aborted.promise])
              if (part.done) return part
              const value = part.value
              const raw = value.type === "raw" ? value.rawValue : undefined
              const response = raw && typeof raw === "object" && "response" in raw ? raw.response : undefined
              const error =
                raw && typeof raw === "object" && "error" in raw
                  ? raw.error
                  : response && typeof response === "object" && "error" in response
                    ? response.error
                    : undefined
              if (error) state.outcome = failure(error)
              if (value.type === "error" && RequestCapacity.pressure(state.outcome).type !== "concurrency")
                state.outcome = failure(value.error)
              if (value.type === "raw" && !includeRawChunks) continue
              return part
            }
          }
          if (input.priority === "background" && input.preemptible) {
            while (true) {
              const part = await read()
              if (part.done) break
              buffered.push(part.value)
            }
            await finish(state.outcome.type === "error" ? state.outcome : { type: "success" })
            input.abort.throwIfAborted()
            return { ...result, stream: replay(buffered) }
          }
          return {
            ...result,
            stream: new ReadableStream<LanguageModelV3StreamPart>({
              async pull(controller) {
                await read().then(
                  async (part) => {
                    if (part.done) {
                      await finish(state.outcome.type === "error" ? state.outcome : { type: "success" })
                      controller.close()
                      return
                    }
                    controller.enqueue(part.value)
                  },
                  async (error) => {
                    await finish(input.abort.aborted ? { type: "cancelled" } : failure(error))
                    controller.error(error)
                  },
                )
              },
              async cancel() {
                await finish({ type: "cancelled" })
              },
            }),
          }
        } catch (error) {
          const preempted = ctrl.signal.reason === yielded && !input.abort.aborted
          await finish(preempted || input.abort.aborted ? { type: "cancelled" } : failure(error))
          if (preempted) continue
          input.abort.throwIfAborted()
          // Actual provider failures retain useful output and existing retry
          // protection; only a foreground yield discards unpublished chunks.
          if (buffered.length) return { stream: replay(buffered, error) }
          throw error
        }
      }
    },
  }
}

function replay(parts: LanguageModelV3StreamPart[], error?: unknown) {
  return new ReadableStream<LanguageModelV3StreamPart>({
    start(controller) {
      for (const part of parts) controller.enqueue(part)
      // Preserve queued parts before publishing a terminal failure.
      if (error !== undefined) controller.enqueue({ type: "error", error })
      controller.close()
    },
  })
}

function failure(error: unknown): RequestAdmission.Outcome {
  const api = APICallError.isInstance(error) ? error : undefined
  const message = errorDetail(error)
  const retry = api?.responseHeaders?.["retry-after"]
  const retryAfterMs =
    retry === undefined
      ? undefined
      : Number.isFinite(Number(retry))
        ? Math.max(0, Number(retry) * 1000)
        : Math.max(0, Date.parse(retry) - Date.now())
  const details = {
    message,
    providerMetadata: { streamError: { message, body: api?.responseBody } },
    ...(Number.isFinite(retryAfterMs) ? { retryAfterMs } : {}),
  }
  return {
    type: "error",
    error: new LLMError({
      module: "AISDK",
      method: "stream",
      reason: api?.statusCode === 429 ? new RateLimitReason(details) : new UnknownProviderReason(details),
    }),
  }
}

function errorDetail(value: unknown, depth = 0): string {
  if (typeof value === "string") return value
  if (depth > 3 || !value || typeof value !== "object") return String(value)
  const response = "response" in value ? value.response : undefined
  const nested = response && typeof response === "object" && "error" in response ? response.error : undefined
  return (
    [
      ...["message", "code", "type", "error"].flatMap((name) =>
        name in value ? [errorDetail(Reflect.get(value, name), depth + 1)] : [],
      ),
      ...(nested ? [errorDetail(nested, depth + 1)] : []),
    ].join(" ") || "Provider stream error"
  )
}

export * as LLMAdmission from "./admission"
