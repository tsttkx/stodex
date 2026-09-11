export * as SessionExecution from "./execution"

import { Context, Effect, Layer } from "effect"
import { LayerNode } from "../effect/layer-node"
import { Node } from "../effect/app-node"
import { SessionRunner } from "./runner/index"
import { SessionSchema } from "./schema"
import { ModelV2 } from "../model"
import { SessionShell } from "./shell"

export interface Interface {
  readonly summarize: (sessionID: SessionSchema.ID) => Effect.Effect<void, SessionRunner.RunError>
  /** Snapshots active execution owned by this process. */
  readonly active: Effect.Effect<ReadonlySet<SessionSchema.ID>>
  /** Starts execution while idle or joins the active execution. */
  readonly resume: (sessionID: SessionSchema.ID) => Effect.Effect<void, SessionRunner.RunError>
  /** Joins active execution without starting an idle Session. */
  readonly wait: (sessionID: SessionSchema.ID) => Effect.Effect<void>
  /** Serializes one manual compaction after current Session work. */
  readonly compact: (input: {
    readonly sessionID: SessionSchema.ID
    readonly customInstructions?: string
    readonly model?: ModelV2.Ref
    readonly reason?: "auto" | "manual"
  }) => Effect.Effect<void, SessionRunner.RunError>
  /** Serializes one user-initiated local command with other work for the Session. */
  readonly shell: (
    input: SessionShell.Input & { readonly resume: boolean },
  ) => Effect.Effect<void, SessionRunner.RunError>
  /** Registers newly recorded work. Repeated wakeups may coalesce. */
  readonly wake: (sessionID: SessionSchema.ID) => Effect.Effect<void>
  /** Interrupt active work owned by this process. Idle interruption is a no-op. */
  readonly interrupt: (sessionID: SessionSchema.ID) => Effect.Effect<void>
}

/** Routes execution from a Session ID to the runner owned by that Session's Location. */
export class Service extends Context.Service<Service, Interface>()("@opencode/v2/SessionExecution") {}

export const node = LayerNode.unbound(Service, Node.tags.values.global)

/** Low-level compatibility layer for callers that only need durable Session recording. */
export const noopLayer = Layer.succeed(
  Service,
  Service.of({
    active: Effect.succeed(new Set()),
    resume: () => Effect.void,
    wait: () => Effect.void,
    compact: () => Effect.void,
    summarize: () => Effect.void,
    shell: () => Effect.void,
    wake: () => Effect.void,
    interrupt: () => Effect.void,
  }),
)
