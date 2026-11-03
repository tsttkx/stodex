import { Effect, Layer } from "effect"
import { makeGlobalNode } from "@stodex-ai/core/effect/app-node"
import { AgentHost } from "@stodex-ai/core/session/agent-host"
import type { SessionID } from "@stodex-ai/schema/session-id"
import { SessionHostControl } from "./session-host-control"

export { attach, attachment, find, idleTime, prepareStartup, run, share, write } from "./session-host-control"
export type { Options } from "./session-host-control"

const failure = (cause: unknown) =>
  new AgentHost.Error({ message: cause instanceof Error ? cause.message : String(cause) })

/** Preserve the service boundary's failure shape for the Promise-based CLI. */
export function failed(cause: unknown, signal?: AbortSignal): Promise<never> {
  return Effect.runPromise(signal?.aborted ? Effect.never : Effect.fail(failure(cause)), { signal })
}

/** The CLI and service adapter share one process, lock, and lease implementation. */
export function manager(options: SessionHostControl.Options = {}): AgentHost.Interface & {
  collectIdle: (sessionID: SessionID, now?: number) => Effect.Effect<boolean, AgentHost.Error>
  stopIfUnattached: (sessionID: SessionID, hostID: string) => Effect.Effect<void, AgentHost.Error>
} {
  const control = SessionHostControl.manager(options)
  return {
    ensure: (input) => Effect.tryPromise({ try: (signal) => control.ensure(input, signal), catch: failure }),
    list: () => Effect.tryPromise({ try: () => control.list(), catch: failure }),
    retain: (sessionID, background) => Effect.tryPromise({ try: (signal) => control.retain(sessionID, background, signal), catch: failure }),
    stop: (sessionID) => Effect.tryPromise({ try: (signal) => control.stop(sessionID, signal), catch: failure }),
    collectIdle: (sessionID, now) => Effect.tryPromise({ try: (signal) => control.collectIdle(sessionID, now, signal), catch: failure }),
    stopIfUnattached: (sessionID, hostID) => Effect.tryPromise({ try: (signal) => control.stopIfUnattached(sessionID, hostID, signal), catch: failure }),
  }
}

export const node = makeGlobalNode({
  service: AgentHost.Service,
  layer: Layer.sync(AgentHost.Service, () => manager()),
  deps: [],
})

export * as SessionHost from "./session-host"
