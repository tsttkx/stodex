export * as SessionRecovery from "./recovery"

import { Context, Layer } from "effect"
import { makeGlobalNode } from "../effect/app-node"
import type { SessionMessage } from "./message"

export const CONTINUATION_PROMPT = "Continue from where you left off."

export type TurnInterruptionState =
  | { readonly kind: "none" }
  | { readonly kind: "interrupted_prompt"; readonly message: SessionMessage.User }
  | { readonly kind: "interrupted_turn" }

export interface Interface {
  readonly enabled: () => boolean
}

export class Service extends Context.Service<Service, Interface>()("@opencode/SessionRecovery") {}

const layer = Layer.succeed(
  Service,
  Service.of({ enabled: () => Boolean(process.env.CLAUDE_CODE_RESUME_INTERRUPTED_TURN) }),
)

/** Claude resume detection adapted to Stodex's explicit assistant settlement fields. */
export const detectTurnInterruption = (messages: ReadonlyArray<SessionMessage.Message>): TurnInterruptionState => {
  const last = messages.findLast(
    (message) =>
      message.type !== "system" &&
      message.type !== "agent-switched" &&
      message.type !== "model-switched" &&
      !(message.type === "assistant" && message.finish === "error"),
  )
  if (!last) return { kind: "none" }
  if (last.type === "assistant") {
    if (last.finish !== undefined) return { kind: "none" }
    return { kind: "interrupted_turn" }
  }
  if (last.type === "user") return { kind: "interrupted_prompt", message: last }
  return { kind: "none" }
}

export const node = makeGlobalNode({ service: Service, layer, deps: [] })
