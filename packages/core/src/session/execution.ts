export * as SessionExecution from "./execution"

import { Context, Effect, Layer } from "effect"
import { LayerNode } from "../effect/layer-node"
import { Node } from "../effect/app-node"
import { SessionRunner } from "./runner/index"
import { SessionSchema } from "./schema"
import { ModelV2 } from "../model"
import { SessionShell } from "./shell"
import { SessionRevert } from "./revert"
import { Revert } from "@stodex-ai/schema/revert"
import { Snapshot } from "../snapshot"
import type { Tool } from "../tool/tool"

export type RevertOperation = { readonly sessionID: SessionSchema.ID } & (
  | ({ readonly action: "stage" } & SessionRevert.StageInput)
  | { readonly action: "clear" | "commit" }
)
export interface Interface {
  /** Runs file/history maintenance under the existing Session owner, without starting a provider turn. */
  readonly revert?: (
    input: RevertOperation,
  ) => Effect.Effect<Revert.State | undefined, SessionRevert.MessageNotFoundError | Snapshot.Error>

  /** Routes an ordinary agent message through the original task owner's Location. */
  readonly messageTask?: NonNullable<Tool.Context["sendAgentMessage"]>
  /** Register observation before admitting an ordinary Task's first input. Does not start execution. */
  readonly prepareTask?: (input: {
    readonly sessionID: SessionSchema.ID
    readonly taskID: string
    /** Keep the source task lifecycle while execution uses the child's actual Location. */
    readonly run?: (runner: SessionRunner.Interface) => Effect.Effect<SessionRunner.QueryResult, SessionRunner.RunError>
    /** Stop task preparation after the Session owner has been interrupted. */
    readonly cancel?: () => Effect.Effect<void>
  }) => Effect.Effect<TaskObservation, SessionRunner.RunError>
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
    readonly requestID?: string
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
  /** Explicit user input may restart an idle teammate through its existing lifecycle adapter. */
  readonly wakeUser?: (sessionID: SessionSchema.ID) => Effect.Effect<void>
  /** Interrupt active work owned by this process. Idle interruption is a no-op. */
  readonly interrupt: (sessionID: SessionSchema.ID) => Effect.Effect<void>
}

export interface TaskObservation {
  /** Called after durable input admission; registration alone cannot start provider work. */
  readonly activate: Effect.Effect<void>
  readonly wait: Effect.Effect<SessionRunner.QueryResult, SessionRunner.RunError>
  /** The capability is valid only for this logical Task, including successor drains. */
  readonly interrupt: Effect.Effect<void>
  /** Release only after the task's execution and lifecycle cleanup have finished. */
  readonly release: Effect.Effect<void>
}

/** Routes execution from a Session ID to the runner owned by that Session's Location. */
export class Service extends Context.Service<Service, Interface>()("@stodex/v2/SessionExecution") {}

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
