import { Effect } from "effect"
import type { SessionV1 } from "@opencode-ai/core/v1/session"

export type Decision = { ok: true } | { ok: false; reason: string; feedback: string }
export type Check = (messages: readonly SessionV1.WithParts[]) => Effect.Effect<Decision, Error>

// In-process, explicitly bound child sessions only. No default policy, command
// execution, persisted callback, or cross-session fallback is installed here.
const bindings = new Map<string, Check>()

export function withCheck<A, E, R>(sessionID: string, check: Check, effect: Effect.Effect<A, E, R>) {
  return Effect.acquireUseRelease(
    Effect.sync(() => {
      if (bindings.has(sessionID)) throw new Error("A completion check is already bound to this session")
      bindings.set(sessionID, check)
      return check
    }),
    () => effect,
    (bound) =>
      Effect.sync(() => {
        if (bindings.get(sessionID) === bound) bindings.delete(sessionID)
      }),
  )
}

export function evaluate(sessionID: string, messages: readonly SessionV1.WithParts[]) {
  return bindings.get(sessionID)?.(messages) ?? Effect.succeed<Decision>({ ok: true })
}

export function active(sessionID: string) {
  return bindings.has(sessionID)
}

export * as CompletionCheck from "./completion-check"
