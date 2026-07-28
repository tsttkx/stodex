import { Context, Effect, Layer } from "effect"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { ToolRegistry } from "./registry"
import { SessionPrompt } from "@/session/prompt"
import { Session } from "@/session/session"
import { MessageID, SessionID } from "@/session/schema"
import {
  coordinatorConcurrencySlotAvailable,
  coordinatorControlSessionIDs,
  coordinatorDispatchIsIssued,
  setCoordinatorDispatchCapacityWaiting,
  type CoordinatorDispatchAction,
  type CoordinatorExecution,
  type DispatchRole,
} from "./coordinator-state"
import type { TaskPromptOps } from "./task"
import { ModelCapacity, type Reservation } from "./model-capacity"
import { Provider } from "@/provider/provider"
import { ProviderV2 } from "@opencode-ai/core/provider"
import { ModelV2 } from "@opencode-ai/core/model"
import { Agent } from "@/agent/agent"

export interface Interface {
  readonly dispatch: (execution: CoordinatorExecution, action: CoordinatorDispatchAction) => Effect.Effect<void>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/CoordinatorSubagentDispatcher") {}

export interface Dependencies {
  readonly registry: Pick<ToolRegistry.Interface, "named">
  readonly prompts: Pick<SessionPrompt.Interface, "cancel" | "resolvePromptParts" | "prompt">
  readonly sessions: Pick<Session.Interface, "get" | "messages">
  readonly capacity: ModelCapacity.Interface
  readonly capacitySettings: (model: { providerID: ProviderV2.ID; modelID: ModelV2.ID }) => Effect.Effect<{
    readonly limit: number
    readonly key: string
  }>
  readonly subagentModel: (
    name: string,
  ) => Effect.Effect<{ providerID: ProviderV2.ID; modelID: ModelV2.ID } | undefined>
}

export const dispatchCoordinatorAction = Effect.fn("CoordinatorSubagentDispatcher.dispatch")(function* (
  deps: Dependencies,
  execution: CoordinatorExecution,
  action: CoordinatorDispatchAction,
) {
  if (!coordinatorDispatchIsIssued(execution.project_directory, action.dispatch_key)) return
  const parents = yield* Effect.forEach(coordinatorControlSessionIDs(execution), (sessionID) =>
    deps.sessions.get(SessionID.make(sessionID)).pipe(Effect.catch(() => Effect.succeed(undefined))),
  )
  const parent = parents.find((session) => session !== undefined)
  if (!parent) throw new Error(`Coordinator execution ${execution.id} has no live control session`)
  const messages = yield* deps.sessions.messages({ sessionID: parent.id }).pipe(Effect.orDie)
  const assistant = messages.findLast((message) => message.info.role === "assistant")
  const parentModel = parent.model
    ? { modelID: parent.model.id, providerID: parent.model.providerID }
    : assistant?.info.role === "assistant"
      ? { modelID: assistant.info.modelID, providerID: assistant.info.providerID }
      : undefined
  if (!parentModel) throw new Error(`Coordinator execution ${execution.id} has no parent model for dispatch`)
  const model = (yield* deps.subagentModel(action.subagent_type)) ?? parentModel
  // 槽位预检：没槽就先不动手（标 waiting，等 job 结束的 wake 重试），避免走到 registerCoordinatorJob
  // 撞限抛错——那时会话已建、凭据已领，失败即拆，每个 Reactor 周期空转一遍。预检非原子，真把关仍在 register。
  const dispatchRole: DispatchRole | undefined =
    action.subagent_type === "worker" || action.subagent_type === "reviewer" || action.subagent_type === "architect"
      ? action.subagent_type
      : undefined
  if (
    dispatchRole &&
    !coordinatorConcurrencySlotAvailable({ execution, role: dispatchRole, provider_id: model.providerID })
  ) {
    setCoordinatorDispatchCapacityWaiting(execution, action.dispatch_key, true)
    yield* Effect.logInfo("coordinator dispatch waiting for concurrency slot", {
      execution: execution.id,
      dispatch: action.dispatch_key,
      role: dispatchRole,
    })
    return
  }
  const settings = yield* deps.capacitySettings(model)
  const acquired = yield* deps.capacity.acquire({
    provider_id: model.providerID,
    model_id: model.modelID,
    capacity_key: settings.key,
    configured_limit: settings.limit,
    project_directory: execution.project_directory,
    execution_id: execution.id,
    dispatch_key: action.dispatch_key,
  })
  if (!acquired.acquired) {
    setCoordinatorDispatchCapacityWaiting(execution, action.dispatch_key, true)
    yield* Effect.logInfo("coordinator dispatch waiting for model capacity", {
      execution: execution.id,
      dispatch: action.dispatch_key,
      provider: model.providerID,
      model: model.modelID,
      effectiveLimit: acquired.effective_limit,
      retryAt: acquired.retry_at,
    })
    return
  }
  setCoordinatorDispatchCapacityWaiting(execution, action.dispatch_key, false)
  const task = (yield* deps.registry.named()).task
  const reservation: Reservation = {
    lease: acquired.lease,
    heartbeat: () => deps.capacity.heartbeat(acquired.lease),
    pressure: (retryAt) => deps.capacity.pressure(acquired.lease, retryAt),
    release: (outcome) => deps.capacity.release(acquired.lease, outcome),
  }

  yield* Effect.gen(function* () {
    yield* Effect.gen(function* () {
      while (yield* reservation.heartbeat()) yield* Effect.sleep(2_000)
      yield* Effect.logWarning("coordinator capacity lease lost during dispatch startup", {
        execution: execution.id,
        dispatch: action.dispatch_key,
      })
    }).pipe(Effect.forkScoped)
    yield* task.execute(
      {
        description: action.description,
        prompt: action.prompt,
        subagent_type: action.subagent_type,
        background: true,
      },
      {
        sessionID: parent.id,
        messageID: assistant?.info.id ?? MessageID.ascending(),
        agent: parent.agent ?? "main",
        abort: new AbortController().signal,
        messages,
        metadata: () => Effect.void,
        ask: () => Effect.void,
        extra: {
          bypassAgentCheck: true,
          coordinatorProgrammatic: true,
          coordinatorModel: parentModel,
          coordinatorVariant: assistant?.info.role === "assistant" ? assistant.info.variant : undefined,
          coordinatorCapacity: reservation,
          promptOps: {
            cancel: (sessionID) => deps.prompts.cancel(sessionID),
            resolvePromptParts: (template) => deps.prompts.resolvePromptParts(template),
            prompt: (input) => deps.prompts.prompt(input),
          } satisfies TaskPromptOps,
        },
      },
    )
  }).pipe(
    Effect.scoped,
    Effect.tapCause(() => reservation.release("failure")),
  )
})

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const registry = yield* ToolRegistry.Service
    const prompts = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const capacity = yield* ModelCapacity.Service
    const provider = yield* Provider.Service
    const agents = yield* Agent.Service

    return Service.of({
      dispatch: (execution, action) =>
        dispatchCoordinatorAction(
          {
            registry,
            prompts,
            sessions,
            capacity,
            subagentModel: (name) => agents.get(name).pipe(Effect.map((agent) => agent?.model)),
            capacitySettings: Effect.fn("CoordinatorSubagentDispatcher.capacitySettings")(function* (model) {
              const selected = yield* provider.getModel(model.providerID, model.modelID).pipe(Effect.orDie)
              const source = yield* provider.getProvider(model.providerID)
              const configured =
                selected.options["coordinatorConcurrency"] ??
                source.options?.["coordinatorConcurrency"] ??
                process.env.OPENCODE_COORDINATOR_MODEL_CONCURRENCY
              const key =
                selected.options["coordinatorCapacityKey"] ?? source.options?.["coordinatorCapacityKey"] ?? "default"
              const parsed =
                typeof configured === "number" ? configured : Number.parseInt(String(configured ?? "4"), 10)
              return {
                limit: Number.isFinite(parsed) ? Math.max(1, Math.min(64, parsed)) : 4,
                key: String(key),
              }
            }),
          },
          execution,
          action,
        ),
    })
  }),
)

export const node = LayerNode.make({
  service: Service,
  layer,
  deps: [ToolRegistry.node, SessionPrompt.node, Session.node, ModelCapacity.node, Provider.node, Agent.node],
})

export * as CoordinatorSubagentDispatcher from "./coordinator-dispatcher"
