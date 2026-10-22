export * as WorkflowInteractionNotifier from "./workflow-interaction-notifier"

import { createHash } from "node:crypto"
import path from "node:path"
import { Context, Effect, Layer, Option, Queue, Schema, Stream } from "effect"
import { makeGlobalNode } from "@stodex-ai/core/effect/app-node"
import { EventV2 } from "@stodex-ai/core/event"
import { QuestionV1 } from "@stodex-ai/schema/question-v1"
import { Session } from "@/session/session"
import { SessionID } from "@/session/schema"
import { CoordinatorMainNotifier } from "./coordinator-main-notifier"
import type { CoordinatorExecution } from "./coordinator-state"

export interface RecordInput {
  readonly hostSessionID: string
  readonly sourceSessionID: string
  readonly requestID: string
  readonly kind: CoordinatorMainNotifier.WorkflowInteraction["kind"]
  readonly event: CoordinatorMainNotifier.WorkflowInteraction["event"]
  readonly text: string
  readonly notify: boolean
  readonly execution?: CoordinatorExecution
}

export interface Interface {
  readonly record: (input: RecordInput) => Effect.Effect<void, Error>
  readonly resolve: (sourceSessionID: string, options?: { allowRoot?: boolean }) => Effect.Effect<{ hostSessionID: string; execution?: CoordinatorExecution } | undefined, Error>
}

export class Service extends Context.Service<Service, Interface>()("@stodex/WorkflowInteractionNotifier") {}

const layer = Layer.effect(Service, Effect.gen(function* () {
  const sessions = yield* Session.Service
  const events = yield* EventV2.Service
  const notifier = yield* CoordinatorMainNotifier.Service
  const lineage = Effect.fn("WorkflowInteractionNotifier.lineage")(function* (source: Session.Info, stop?: string) {
    const ancestors = [source]
    const visited = new Set<string>([source.id])
    let child = source
    while (child.parentID && child.id !== stop) {
      if (visited.has(child.parentID)) return
      visited.add(child.parentID)
      const parent = yield* sessions.get(child.parentID)
      if (child.projectID !== parent.projectID || child.workspaceID !== parent.workspaceID) return
      if (path.resolve(child.directory) !== path.resolve(parent.directory)) {
        // Worktree placement changes the directory, not the owning Session.
        // Validate every edge so nested agents cannot use a forged origin to
        // bypass the persisted parent chain.
        const { TaskIsolation } = yield* Effect.promise(() => import("@stodex-ai/core/session/task-isolation"))
        const isolation = Schema.decodeUnknownOption(TaskIsolation.State)(child.metadata?.taskIsolation)
        if (Option.isNone(isolation) || isolation.value.phase !== "active" ||
          path.resolve(isolation.value.directory, isolation.value.subpath) !== path.resolve(child.directory) ||
          path.resolve(isolation.value.origin.directory) !== path.resolve(parent.directory) ||
          isolation.value.origin.workspaceID !== parent.workspaceID) return
      }
      ancestors.push(parent)
      child = parent
    }
    return ancestors
  })
  const resolve = Effect.fn("WorkflowInteractionNotifier.resolve")(function* (sourceSessionID: string, options?: { allowRoot?: boolean }) {
    const source = yield* sessions.get(SessionID.make(sourceSessionID))
    const workflow = source.metadata?.staticWorkflow
    const executionID = workflow && typeof workflow === "object" && "executionID" in workflow && typeof workflow.executionID === "string"
      ? workflow.executionID : undefined
    const { getCoordinatorExecution } = yield* Effect.promise(() => import("./coordinator-state"))
    const execution = executionID ? getCoordinatorExecution(source.directory, executionID) : undefined
    if (executionID && !execution) return
    const ancestors = yield* lineage(source, execution?.root_session_id)
    const host = ancestors?.at(-1)
    if (!host || (execution && host.id !== execution.root_session_id)) return
    if (execution && workflow && typeof workflow === "object" && "hostSessionID" in workflow &&
      workflow.hostSessionID !== execution.root_session_id) return
    if (source.id === host.id && !execution && !options?.allowRoot) return
    return { hostSessionID: host.id, ...(execution ? { execution } : {}) }
  })
  const record = Effect.fn("WorkflowInteractionNotifier.record")(function* (input: RecordInput) {
    const source = yield* sessions.get(SessionID.make(input.sourceSessionID))
    const host = yield* sessions.get(SessionID.make(input.hostSessionID))
    const ancestors = new Set((yield* lineage(source, host.id))?.map((session) => session.id))
    if (!ancestors.has(host.id)) return
    const { enqueueCoordinatorMainNotification, getCoordinatorExecution } = yield* Effect.promise(() => import("./coordinator-state"))
    const execution = input.execution ? getCoordinatorExecution(source.directory, input.execution.id) : undefined
    if (input.execution && (!execution || execution.root_session_id !== host.id ||
      path.resolve(execution.project_directory) !== path.resolve(source.directory))) return
    const workflow = source.metadata?.staticWorkflow
    if (execution && workflow && typeof workflow === "object" && "executionID" in workflow && workflow.executionID !== execution.id) return
    const notificationID = `${execution?.id ?? host.id}:${input.kind}:${input.requestID}:${input.event}`
    const interaction: CoordinatorMainNotifier.WorkflowInteraction = {
      kind: input.kind, event: input.event, requestID: input.requestID, sourceSessionID: source.id,
      ...(execution ? { executionID: execution.id } : {}),
      text: [
        `${execution ? "Static Workflow" : "后台任务"}：${execution?.label ?? source.title}`,
        ...(execution ? [`工作流状态：${execution.status === "active" && execution.graph_revision === 0 ? "planning" : execution.status}`] : []),
        input.text,
      ].join("\n"),
    }
    const progress = execution && input.notify ? yield* Effect.gen(function* () {
      const { workflowProgress } = yield* Effect.promise(() => import("./static-task-observer"))
      const snapshot = yield* workflowProgress(source.directory, execution.id, ancestors, host.id, source.id)
      return snapshot?.text ?? "Workflow 进度快照不可用；当前阶段与完成任务数未知。"
    }).pipe(Effect.catch(() => Effect.succeed("Workflow 进度快照不可用；当前阶段与完成任务数未知。"))) : undefined
    const notification: CoordinatorMainNotifier.Notification = {
      notification_id: notificationID,
      message_id: `msg_interaction_${createHash("sha256").update(notificationID).digest("hex")}`,
      session_id: host.id,
      status: input.event === "requested" ? "blocked" : "running",
      interaction,
      recordOnly: !input.notify,
      text: [interaction.text, ...(progress ? [progress] : []),
        "这是交互发生时的状态记录；用户可能已在原弹层回答或取消。请简短通告所提供的进度，不要代答、重新调用question/权限请求，或要求用户再次确认。原交互与后台任务自行继续。"].join("\n"),
    }
    // Durable outbox retries admission failures; immediate delivery makes the
    // transcript record independent of the next scheduler cycle or model turn.
    if (execution) enqueueCoordinatorMainNotification(execution, notification)
    yield* notifier.notify(notification)
  })
  const service = Service.of({
    record: (input) => record(input).pipe(Effect.mapError((error) => error instanceof Error ? error : new Error(String(error)))),
    resolve: (sourceSessionID, options) => resolve(sourceSessionID, options).pipe(Effect.mapError((error) => error instanceof Error ? error : new Error(String(error)))),
  })

  const pending = new Map<string, { request: typeof QuestionV1.Request.Type; hostSessionID: string; execution?: CoordinatorExecution }>()
  const queue = yield* Queue.unbounded<EventV2.Payload>()
  const unsubscribe = yield* events.listen((event) => Effect.sync(() => {
    if (/^question(?:\.v2)?\.(asked|replied|rejected)$/.test(event.type)) Queue.offerUnsafe(queue, event)
  }))
  yield* Effect.addFinalizer(() => unsubscribe.pipe(Effect.andThen(Queue.shutdown(queue))))
  const consume = Effect.fn("WorkflowInteractionNotifier.question")(function* (event: EventV2.Payload) {
    if (event.type.endsWith(".asked")) {
      const request = Schema.decodeUnknownSync(QuestionV1.Request)(event.data)
      const owner = yield* service.resolve(request.sessionID)
      if (!owner || (owner.hostSessionID === request.sessionID && !owner.execution)) return
      pending.set(request.id, { request, ...owner })
      yield* service.record({ ...owner, sourceSessionID: request.sessionID, requestID: request.id,
        kind: "question", event: "requested", notify: !owner.execution,
        text: ["后台正在等待原提问的用户答复：", ...request.questions.flatMap((question) => [
          `- ${question.header}：${question.question}`,
          ...question.options.map((option) => `  ${option.label}：${option.description}`),
          ...(question.multiple ? ["  可多选。"] : []),
        ])].join("\n") })
      return
    }
    const reply = event.type.endsWith(".replied") ? Schema.decodeUnknownSync(QuestionV1.Replied)(event.data) : undefined
    const rejected = reply ? undefined : Schema.decodeUnknownSync(QuestionV1.Rejected)(event.data)
    const requestID = reply?.requestID ?? rejected!.requestID
    const saved = pending.get(requestID)
    if (!saved || saved.request.sessionID !== (reply?.sessionID ?? rejected!.sessionID)) return
    pending.delete(requestID)
    yield* service.record({ execution: saved.execution, hostSessionID: saved.hostSessionID, sourceSessionID: saved.request.sessionID,
      requestID, kind: "question", event: reply ? "answered" : "rejected", notify: false,
      text: reply ? ["用户已答复原后台提问：", ...saved.request.questions.map((question, index) =>
        `- ${question.question}\n  答复：${reply.answers[index]?.join("、") || "未回答（不代表同意）"}${reply.annotations?.[question.question]?.notes ? `\n  补充：${reply.annotations[question.question]!.notes}` : ""}`),
        ...(reply.feedback ? [`反馈：${reply.feedback}`] : []),
        ...(reply.attachments?.length ? [`附有 ${reply.attachments.length} 个附件。`] : []),
      ].join("\n") : "后台提问已关闭或取消；未收到答复，也未授予确认。" })
  })
  // Event publication must never await notification hooks or a Main model turn.
  yield* Stream.fromQueue(queue).pipe(Stream.runForEach((event) => consume(event).pipe(
    Effect.catchCause((cause) => Effect.logWarning("Workflow interaction record failed", { cause, event: event.type })),
  )), Effect.forkScoped)
  return service
}))

export const node = makeGlobalNode({ service: Service, layer,
  deps: [Session.node, EventV2.node, CoordinatorMainNotifier.node] })
