import { Context, Effect, Layer, Schema } from "effect"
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
import { ProviderV2 } from "@opencode-ai/core/provider"
import { ModelV2 } from "@opencode-ai/core/model"
import { Agent } from "@/agent/agent"
import { Database } from "@opencode-ai/core/database/database"
import { SessionMessageTable } from "@opencode-ai/core/session/sql"
import { and, desc, eq } from "drizzle-orm"

export interface Interface {
  readonly dispatch: (execution: CoordinatorExecution, action: CoordinatorDispatchAction) => Effect.Effect<void>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/CoordinatorSubagentDispatcher") {}

export interface Dependencies {
  readonly registry: Pick<ToolRegistry.Interface, "named">
  readonly prompts: Pick<SessionPrompt.Interface, "cancel" | "resolvePromptParts" | "prompt">
  readonly sessions: Pick<Session.Interface, "get" | "messages">
  readonly subagentModel: (
    name: string,
  ) => Effect.Effect<{ providerID: ProviderV2.ID; modelID: ModelV2.ID } | undefined>
  readonly currentModel?: (sessionID: SessionID) => Effect.Effect<ModelV2.Ref | undefined>
}

export const currentModel = Effect.fn("CoordinatorSubagentDispatcher.currentModel")(function* (sessionID: SessionID) {
  const database = yield* Database.Service
  const row = yield* database.db
    .select({ data: SessionMessageTable.data })
    .from(SessionMessageTable)
    .where(and(eq(SessionMessageTable.session_id, sessionID), eq(SessionMessageTable.type, "assistant")))
    .orderBy(desc(SessionMessageTable.seq))
    .limit(1)
    .get()
    .pipe(Effect.orDie)
  if (!row) return
  const message = yield* Schema.decodeUnknownEffect(Schema.Struct({ model: ModelV2.Ref }))(row.data).pipe(Effect.orDie)
  return message.model
})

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
  const currentModel =
    !parent.model && !assistant && deps.currentModel ? yield* deps.currentModel(parent.id) : undefined
  const parentModel = parent.model
    ? { modelID: parent.model.id, providerID: parent.model.providerID }
    : currentModel
      ? { modelID: currentModel.id, providerID: currentModel.providerID }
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
  setCoordinatorDispatchCapacityWaiting(execution, action.dispatch_key, false)
  const task = (yield* deps.registry.named()).task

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
      agent: parent.agent ?? "general",
      abort: new AbortController().signal,
      messages,
      metadata: () => Effect.void,
      ask: () => Effect.void,
      extra: {
        bypassAgentCheck: true,
        coordinatorProgrammatic: true,
        coordinatorModel: parentModel,
        coordinatorVariant:
          parent.model?.variant ??
          currentModel?.variant ??
          (assistant?.info.role === "assistant" ? assistant.info.variant : undefined),
        promptOps: {
          cancel: (sessionID) => deps.prompts.cancel(sessionID),
          resolvePromptParts: (template) => deps.prompts.resolvePromptParts(template),
          prompt: (input) => deps.prompts.prompt(input),
        } satisfies TaskPromptOps,
      },
    },
  )
})

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const registry = yield* ToolRegistry.Service
    const prompts = yield* SessionPrompt.Service
    const sessions = yield* Session.Service
    const agents = yield* Agent.Service
    const database = yield* Database.Service

    return Service.of({
      dispatch: (execution, action) =>
        dispatchCoordinatorAction(
          {
            registry,
            prompts,
            sessions,
            subagentModel: (name) => agents.get(name).pipe(Effect.map((agent) => agent?.model)),
            currentModel: (sessionID) =>
              currentModel(sessionID).pipe(Effect.provideService(Database.Service, database)),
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
  deps: [ToolRegistry.node, SessionPrompt.node, Session.node, Agent.node, Database.node],
})

export * as CoordinatorSubagentDispatcher from "./coordinator-dispatcher"
