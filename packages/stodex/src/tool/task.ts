import * as Tool from "./tool"
import DESCRIPTION from "./task.txt"
import { ToolJsonSchema } from "./json-schema"
import { SessionV1 } from "@stodex-ai/core/v1/session"
import { BackgroundJob } from "@/background/job"
import { Session } from "@/session/session"
import { SessionID, MessageID, PartID } from "../session/schema"
import { MessageV2 } from "../session/message-v2"
import { Agent } from "../agent/agent"
import { deriveSubagentSessionPermission } from "../agent/subagent-permissions"
import type { SessionPrompt } from "../session/prompt"
import { Config } from "@/config/config"
import { Cause, Effect, Exit, Schema, Scope } from "effect"
import { EffectBridge } from "@/effect/bridge"
import { RuntimeFlags } from "@/effect/runtime-flags"
import { ContextProfile } from "@/session/context-profile"
import { CompletionCheck } from "@/session/completion-check"
import { SessionStatus } from "@/session/status"
import { renderTaskNotification } from "@/session/task-notification"
import { Database } from "@stodex-ai/core/database/database"
import { InstanceState } from "@/effect/instance-state"
import fs from "fs"
import path from "path"
import { harvestToolExecutions, persistToolExecutions, hasSuccessfulExecution, WEB_TOOLS } from "./coordinator-evidence"
import {
  bindCoordinatorSession,
  claimCoordinatorDispatch,
  COORDINATOR_UNFINISHED_STATUSES,
  confirmCoordinatorDispatch,
  coordinatorControlSessionIDs,
  coordinatorSessionCanControl,
  coordinatorSessionScope,
  createCoordinatorExecution,
  finishCoordinatorJob,
  getCoordinatorExecution,
  heartbeatCoordinatorJob,
  registerCoordinatorJob,
  readCoordinatorAttempt,
  readTaskGraph,
  readCoordinatorReviewDecision,
  recordCoordinatorEvent,
  recordCoordinatorJobUsage,
  releaseCoordinatorDispatch,
  resolveCoordinatorExecution,
  unbindCoordinatorSession,
  startCoordinatorJob,
  setCoordinatorSessionScope,
  withCoordinatorProcessLock,
  type DispatchRole,
} from "./coordinator-state"

export interface TaskPromptOps {
  cancel(sessionID: SessionID): Effect.Effect<void>
  resolvePromptParts(template: string): Effect.Effect<SessionPrompt.PromptInput["parts"]>
  prompt(input: SessionPrompt.PromptInput): ReturnType<SessionPrompt.Interface["prompt"]>
}

const id = "task"
const BACKGROUND_DESCRIPTION = [
  "You can optionally run agents in the background using the background parameter. When an agent runs in the background, you will be automatically notified when it completes — do NOT sleep, poll, or proactively check on its progress. Continue with other work or respond to the user instead.",
  "Foreground vs background: Use foreground (default) when you need the agent's results before you can proceed — e.g., research agents whose findings inform your next steps. Use background when you have genuinely independent work to do in parallel.",
].join(" ")
const BACKGROUND_STARTED = [
  "Async agent launched successfully.",
  "The agent is working in the background. You will be notified automatically when it completes.",
  "Briefly tell the user what you launched and end your response. Do not generate any other text — agent results will arrive in a subsequent message.",
].join("\n")
const BACKGROUND_UPDATED = [
  "Additional context sent to the running background task.",
  "The task is still working in the background. You will be notified automatically when it finishes.",
  "DO NOT sleep, poll for progress, ask the task for status, or duplicate this task's work — avoid working with the same files or topics it is using.",
  "Work on non-overlapping tasks, or briefly tell the user what you sent and end your response.",
].join("\n")

const BaseParameterFields = {
  description: Schema.String.annotate({ description: "A short (3-5 words) description of the task" }),
  prompt: Schema.String.annotate({ description: "The task for the agent to perform" }),
  subagent_type: Schema.String.annotate({ description: "The type of specialized agent to use for this task" }),
  task_id: Schema.optional(Schema.String).annotate({
    description:
      "This should only be set if you mean to resume a previous task (you can pass a prior task_id and the task will continue the same subagent session as before instead of creating a fresh one)",
  }),
  execution_id: Schema.optional(Schema.String).annotate({
    description:
      "Required when starting a new Static Workflow coordinator task. Pass the exact execution_id returned by coordinator_execution. Other subagent types must not set this field.",
  }),
  command: Schema.optional(Schema.String).annotate({ description: "The command that triggered this task" }),
}

const BaseParameters = Schema.Struct(BaseParameterFields)

export const Parameters = Schema.Struct({
  ...BaseParameterFields,
  background: Schema.optional(Schema.Boolean).annotate({
    description:
      "Run the agent in the background. You will be notified when it completes. DO NOT sleep, poll, or proactively check on its progress",
  }),
})

/**
 * 从各种错误形态里尽量抽出**可读的 provider 消息**，供协调器错误分类（fatal/transient）匹配。
 * 直接 String(error) 对某些包装/标签错误会丢成 "[object Object]"，让"额度耗尽/没钱"这类
 * 关键信号漏判 → fatal 分类收不到 → 执行不暂停。这个函数把 data.message / responseBody /
 * message 逐层兜出来，保证信号传得到协调器。
 */
function coordinatorErrorText(error: unknown): string {
  if (typeof error === "string" && error.trim()) return error
  const record = error && typeof error === "object" ? (error as Record<string, unknown>) : undefined
  const data = record?.["data"]
  const dataRecord = data && typeof data === "object" ? (data as Record<string, unknown>) : undefined
  const candidates = [
    typeof dataRecord?.["message"] === "string" ? (dataRecord["message"] as string) : "",
    typeof dataRecord?.["responseBody"] === "string" ? (dataRecord["responseBody"] as string) : "",
    typeof record?.["message"] === "string" ? (record["message"] as string) : "",
  ].filter((s) => s.trim())
  if (candidates.length > 0) return candidates.join("\n").slice(0, 4000)
  const s = String(error)
  if (s && s !== "[object Object]") return s
  try {
    return JSON.stringify(error).slice(0, 4000)
  } catch {
    return s
  }
}

function renderOutput(input: {
  sessionID: SessionID
  state: "running" | "completed" | "error"
  summary?: string
  text: string
}) {
  const tag = input.state === "error" ? "task_error" : "task_result"
  return [
    `<task id="${input.sessionID}" state="${input.state}">`,
    ...(input.summary ? [`<summary>${input.summary}</summary>`] : []),
    `<${tag}>`,
    input.text,
    `</${tag}>`,
    "</task>",
  ].join("\n")
}

export const TaskTool = Tool.define(
  id,
  Effect.gen(function* () {
    const agent = yield* Agent.Service
    const background = yield* BackgroundJob.Service
    const config = yield* Config.Service
    const sessions = yield* Session.Service
    const scope = yield* Scope.Scope
    const flags = yield* RuntimeFlags.Service
    const database = yield* Database.Service
    const sessionStatus = yield* SessionStatus.Service
    const notified = new Map<string, number>()

    const notificationUsage = Effect.fn("TaskTool.notificationUsage")(function* (
      sessionID: SessionID,
      info: BackgroundJob.Info,
    ) {
      const transcript = yield* sessions.messages({ sessionID }).pipe(Effect.catch(() => Effect.succeed([])))
      const assistants = transcript.flatMap((message) => (message.info.role === "assistant" ? [message.info] : []))
      const latest = assistants.at(-1)
      return {
        totalTokens:
          (latest ? latest.tokens.input + latest.tokens.cache.read + latest.tokens.cache.write : 0) +
          assistants.reduce((total, message) => total + message.tokens.output + message.tokens.reasoning, 0),
        toolUses: transcript.flatMap((message) => message.parts).filter((part) => part.type === "tool").length,
        durationMs: Math.max(0, (info.completed_at ?? Date.now()) - info.started_at),
      }
    })

    const run = Effect.fn("TaskTool.execute")(function* (
      params: Schema.Schema.Type<typeof Parameters>,
      ctx: Tool.Context,
    ) {
      const cfg = yield* config.get()
      const instance = yield* InstanceState.context
      const programmatic = ctx.extra?.coordinatorProgrammatic === true
      const dispatchKey = /^<!--dispatch:([^>\s]+)-->/.exec(params.prompt)?.[1]
      const pipelinePlanning =
        !programmatic && (params.subagent_type === "intake" || params.subagent_type === "architect")
      const pipelineController = !programmatic && params.subagent_type === "coordinator"
      const runInBackground = params.background === true || pipelinePlanning || pipelineController
      const dispatchRole: DispatchRole | undefined =
        params.subagent_type === "worker" || params.subagent_type === "reviewer" || params.subagent_type === "architect"
          ? params.subagent_type
          : undefined
      const planningParentScope =
        params.execution_id && pipelinePlanning ? coordinatorSessionScope(instance.directory, ctx.sessionID) : null
      if (
        params.execution_id &&
        !pipelineController &&
        (planningParentScope?.role !== "coordinator" || planningParentScope.execution_id !== params.execution_id)
      ) {
        return yield* Effect.fail(new Error("execution_id is only valid for a Static Workflow coordinator task"))
      }
      if (dispatchKey && !programmatic) {
        return yield* Effect.fail(
          new Error("Coordinator dispatches may only be claimed by the programmatic Dispatcher"),
        )
      }
      if (
        params.background === true &&
        !flags.experimentalBackgroundSubagents &&
        !programmatic &&
        !pipelineController
      ) {
        return yield* Effect.fail(
          new Error("Background subagents require STODEX_EXPERIMENTAL_BACKGROUND_SUBAGENTS=true"),
        )
      }

      const next = yield* agent.get(params.subagent_type)
      if (!next) {
        return yield* Effect.fail(new Error(`Unknown agent type: ${params.subagent_type} is not a valid agent type`))
      }
      if (!ctx.extra?.bypassAgentCheck) {
        yield* ctx.ask({
          permission: id,
          patterns: [params.subagent_type],
          always: ["*"],
          metadata: {
            description: params.description,
            subagent_type: params.subagent_type,
          },
        })
      }
      if (dispatchKey && !dispatchRole) {
        return yield* Effect.fail(
          new Error(`Coordinator dispatch ${dispatchKey} has invalid role ${params.subagent_type}`),
        )
      }
      if (dispatchKey && params.task_id) {
        return yield* Effect.fail(new Error("Coordinator dispatches must start a fresh task session"))
      }

      const session = params.task_id
        ? yield* sessions.get(SessionID.make(params.task_id)).pipe(Effect.catchCause(() => Effect.succeed(undefined)))
        : undefined
      const resumedExecutionID =
        pipelineController && session
          ? (staticWorkflowExecutionID(session.metadata) ??
            resolveCoordinatorExecution(instance.directory, session.id)?.id)
          : undefined
      if (
        pipelineController &&
        params.execution_id &&
        resumedExecutionID &&
        params.execution_id !== resumedExecutionID
      ) {
        return yield* Effect.fail(
          new Error(
            `Static Workflow coordinator session ${session?.id} belongs to execution ${resumedExecutionID}, not ${params.execution_id}`,
          ),
        )
      }
      const requestedExecutionID = pipelineController ? (params.execution_id ?? resumedExecutionID) : undefined
      if (pipelineController && !requestedExecutionID) {
        return yield* Effect.fail(
          new Error(
            "Starting or resuming a Static Workflow coordinator requires execution_id from the matching coordinator_execution tool result or a task_id already bound to that execution",
          ),
        )
      }
      const requestedExecution = requestedExecutionID
        ? getCoordinatorExecution(instance.directory, requestedExecutionID)
        : null
      if (requestedExecutionID && !requestedExecution) {
        return yield* Effect.fail(new Error(`Static Workflow execution ${requestedExecutionID} does not exist`))
      }
      if (requestedExecution && !coordinatorSessionCanControl(requestedExecution, ctx.sessionID)) {
        return yield* Effect.fail(
          new Error(`Session ${ctx.sessionID} cannot start coordinator for execution ${requestedExecution.id}`),
        )
      }

      const programmaticExecution =
        dispatchKey && ctx.extra?.coordinatorProgrammatic === true
          ? getCoordinatorExecution(instance.directory, dispatchKey.split("/")[0] ?? "")
          : null
      if (programmaticExecution && !coordinatorSessionCanControl(programmaticExecution, ctx.sessionID)) {
        return yield* Effect.fail(new Error("Coordinator programmatic dispatch requires an execution control session"))
      }
      const inheritedExecution =
        ctx.extra?.dynamicWorkflow === true
          ? null
          : (programmaticExecution ??
            requestedExecution ??
            resolveCoordinatorExecution(instance.directory, ctx.sessionID) ??
            (["intake", "architect", "scheduler"].includes(params.subagent_type)
              ? createCoordinatorExecution({
                  project_directory: instance.directory,
                  session_id: ctx.sessionID,
                  mode: "ensure",
                  start_paused: true,
                  review_protocol: "structured",
                  context_protocol: "capsule_v1",
                })
              : null))
      if (pipelineController && !inheritedExecution) {
        return yield* Effect.fail(
          new Error(
            "Static Workflow coordinator task requires coordinator_execution to create and bind an execution first",
          ),
        )
      }
      const inheritedExecutionStatus = inheritedExecution
        ? (getCoordinatorExecution(instance.directory, inheritedExecution.id)?.status ?? inheritedExecution.status)
        : undefined
      if (
        (pipelineController || pipelinePlanning) &&
        inheritedExecution &&
        inheritedExecutionStatus &&
        (inheritedExecutionStatus === "cancelling" ||
          !COORDINATOR_UNFINISHED_STATUSES.includes(inheritedExecutionStatus))
      ) {
        return yield* Effect.fail(
          new Error(
            "Static Workflow execution " +
              inheritedExecution.id +
              " is " +
              inheritedExecutionStatus +
              ` and cannot launch a ${pipelineController ? "coordinator" : "planning task"}; create a new execution first`,
          ),
        )
      }
      if (dispatchKey && !inheritedExecution) {
        return yield* Effect.fail(new Error("Coordinator dispatch requires a bound execution session"))
      }
      if (dispatchKey && inheritedExecution && !dispatchKey.startsWith(`${inheritedExecution.id}/`)) {
        return yield* Effect.fail(new Error("Coordinator dispatch belongs to another execution"))
      }

      const launch = Effect.gen(function* () {
        if (ctx.abort.aborted) return yield* Effect.interrupt
        if (
          params.task_id &&
          !pipelineController &&
          !programmatic &&
          ctx.extra?.dynamicWorkflow !== true &&
          ["intake", "architect", "scheduler", "worker", "reviewer"].includes(next.name)
        ) {
          if (!session?.parentID || path.relative(instance.directory, session.directory) !== "") {
            return yield* Effect.fail(new Error(`Unknown Static Workflow task: ${params.task_id}`))
          }
          const scoped = coordinatorSessionScope(instance.directory, session.id)
          const workflow = session.metadata?.staticWorkflow
          const role =
            scoped?.role ??
            (workflow && typeof workflow === "object" && "role" in workflow ? workflow.role : session.agent)
          const identities = [
            resolveCoordinatorExecution(instance.directory, session.id)?.id,
            scoped?.execution_id,
            staticWorkflowExecutionID(session.metadata),
          ]
          if (
            !inheritedExecution ||
            !identities.some((id) => id === inheritedExecution.id) ||
            identities.some((id) => id !== undefined && id !== inheritedExecution.id) ||
            role !== next.name
          ) {
            return yield* Effect.fail(
              new Error(`task_id ${params.task_id} is not a ${next.name} bound to this execution`),
            )
          }
          // An existing task ID does not authorize adopting another conversation's session.
          // Execution controllers retain access to their run after an explicit history restore.
          const visited = new Set<string>()
          let parentID: SessionID | undefined = session.parentID
          while (parentID && parentID !== ctx.sessionID && !visited.has(parentID)) {
            visited.add(parentID)
            parentID = (yield* sessions.get(parentID).pipe(Effect.catch(() => Effect.succeed(undefined))))?.parentID
          }
          if (parentID !== ctx.sessionID && !coordinatorSessionCanControl(inheritedExecution, ctx.sessionID)) {
            return yield* Effect.fail(
              new Error(`Session ${ctx.sessionID} cannot resume Static Workflow task ${params.task_id}`),
            )
          }
        }
        if (pipelinePlanning && inheritedExecution) {
          const current = getCoordinatorExecution(instance.directory, inheritedExecution.id)
          if (
            !current ||
            current.status === "cancelling" ||
            !COORDINATOR_UNFINISHED_STATUSES.includes(current.status)
          ) {
            return yield* Effect.fail(
              new Error(
                `Static Workflow execution ${inheritedExecution.id} cannot launch a planning task; create a new execution first`,
              ),
            )
          }
        }
        if (pipelineController && inheritedExecution) {
          const current = getCoordinatorExecution(instance.directory, inheritedExecution.id)
          if (
            !current ||
            current.status === "cancelling" ||
            !COORDINATOR_UNFINISHED_STATUSES.includes(current.status)
          ) {
            return yield* Effect.fail(
              new Error(
                `Static Workflow execution ${inheritedExecution.id} cannot launch a coordinator; create a new execution first`,
              ),
            )
          }
          if (
            params.task_id &&
            (!session ||
              (resumedExecutionID && resumedExecutionID !== inheritedExecution.id) ||
              (!resumedExecutionID && session.parentID !== ctx.sessionID))
          ) {
            return yield* Effect.fail(
              new Error(`task_id ${params.task_id} is not a coordinator bound to execution ${inheritedExecution.id}`),
            )
          }
          if (!params.task_id) {
            const children = yield* Effect.forEach(
              [...new Set([...coordinatorControlSessionIDs(current), ctx.sessionID])],
              (parentID) => sessions.children(SessionID.make(parentID), { includeForkTranscript: false }),
            )
            const jobs = new Map((yield* background.list()).map((job) => [job.id, job]))
            const existing = children
              .flat()
              .filter(
                (child) =>
                  staticWorkflowExecutionID(child.metadata) === current.id &&
                  (child.agent === "coordinator" ||
                    (typeof child.metadata?.staticWorkflow === "object" &&
                      child.metadata.staticWorkflow !== null &&
                      "role" in child.metadata.staticWorkflow &&
                      child.metadata.staticWorkflow.role === "coordinator")),
              )
              .sort(
                (left, right) =>
                  Number(jobs.get(right.id)?.status === "running") - Number(jobs.get(left.id)?.status === "running") ||
                  left.time.created - right.time.created,
              )[0]
            if (existing) {
              const running = jobs.get(existing.id)?.status === "running"
              return {
                title: params.description,
                metadata: {
                  parentSessionId: ctx.sessionID,
                  sessionId: existing.id,
                  coordinator_execution: current.id,
                  reused: true,
                  status: running ? "running" : "resume_required",
                  ...(running ? { background: true, jobId: existing.id, sessionTurnBoundary: true } : {}),
                },
                output: renderOutput({
                  sessionID: existing.id,
                  state: running ? "running" : "error",
                  summary: running
                    ? "Existing Static Workflow coordinator is still running"
                    : "Resume the existing Static Workflow coordinator explicitly",
                  text: running
                    ? "The existing coordinator is running or waiting for an answer. No new task or prompt was dispatched. Wait for its result or answer its pending question."
                    : `No new task was dispatched. To explicitly continue this coordinator with its original history, use task_id="${existing.id}" and execution_id="${current.id}". Do not create another coordinator or restart planning roles.`,
                }),
              }
            }
          }
        }
        const parent = yield* sessions.get(ctx.sessionID)
        const dynamicWorkflow = ctx.extra?.dynamicWorkflow === true
        const childPermission = dynamicWorkflow
          ? [...(parent.permission ?? [])]
          : inheritedExecution &&
              ["coordinator", "intake", "architect", "scheduler", "worker", "reviewer"].includes(next.name)
            ? []
            : deriveSubagentSessionPermission({
                parentSessionPermission: parent.permission ?? [],
                subagent: next,
              })
        const childToolDenies = [
          ...(next.permission.some((rule) => rule.permission === "todowrite")
            ? []
            : [{ permission: "todowrite" as const, pattern: "*" as const, action: "deny" as const }]),
          ...(next.permission.some((rule) => rule.permission === id)
            ? []
            : [{ permission: id, pattern: "*" as const, action: "deny" as const }]),
          ...(cfg.experimental?.primary_tools?.map((permission) => ({
            permission,
            pattern: "*" as const,
            action: "deny" as const,
          })) ?? []),
        ]
        const dynamicWorkflowAllowedTools = Array.isArray(ctx.extra?.dynamicWorkflowAllowedTools)
          ? ctx.extra.dynamicWorkflowAllowedTools.filter((tool): tool is string => typeof tool === "string")
          : undefined
        const dynamicWorkflowMaxTokens =
          typeof ctx.extra?.dynamicWorkflowMaxTokens === "number" &&
          Number.isFinite(ctx.extra.dynamicWorkflowMaxTokens) &&
          ctx.extra.dynamicWorkflowMaxTokens > 0
            ? Math.floor(ctx.extra.dynamicWorkflowMaxTokens)
            : undefined
        const nextSession =
          session ??
          (yield* sessions.create({
            parentID: ctx.sessionID,
            title: params.description + ` (@${next.name} subagent)`,
            agent: next.name,
            metadata: dynamicWorkflow
              ? {
                  dynamicWorkflow: {
                    agentID: ctx.extra?.dynamicWorkflowAgentID,
                    attemptID: ctx.extra?.dynamicWorkflowAttemptID,
                    workflowID:
                      typeof ctx.extra?.dynamicWorkflowID === "string"
                        ? ctx.extra.dynamicWorkflowID
                        : "dynamic-workflow",
                    hostSessionID:
                      typeof ctx.extra?.dynamicWorkflowHostSessionID === "string"
                        ? ctx.extra.dynamicWorkflowHostSessionID
                        : ctx.sessionID,
                    interactive: ctx.extra?.dynamicWorkflowInteractive === true,
                    ...(dynamicWorkflowMaxTokens ? { outputTokenBudget: dynamicWorkflowMaxTokens } : {}),
                    ...(dynamicWorkflowAllowedTools ? { allowedTools: dynamicWorkflowAllowedTools } : {}),
                  },
                }
              : inheritedExecution
                ? {
                    staticWorkflow: {
                      executionID: inheritedExecution.id,
                      hostSessionID: inheritedExecution.root_session_id,
                      role: next.name,
                      ...(pipelineController ? { status: "running" } : {}),
                    },
                  }
                : undefined,
            permission: [
              ...childPermission,
              ...childToolDenies.filter(
                (deny) =>
                  !childPermission.some(
                    (rule) =>
                      rule.permission === deny.permission &&
                      rule.pattern === deny.pattern &&
                      rule.action === deny.action,
                  ),
              ),
            ],
          }))
        if (pipelineController && session && inheritedExecution) {
          yield* sessions.setMetadata({
            sessionID: session.id,
            metadata: {
              ...(session.metadata ?? {}),
              staticWorkflow: {
                ...(staticWorkflowExecutionID(session.metadata) === inheritedExecution.id
                  ? (session.metadata?.staticWorkflow as Record<string, unknown>)
                  : {}),
                executionID: inheritedExecution.id,
                hostSessionID: inheritedExecution.root_session_id,
                role: next.name,
                status: "running",
              },
            },
          })
        }

        const coordinatorModel = ctx.extra?.coordinatorModel as
          | { modelID: SessionV1.Assistant["modelID"]; providerID: SessionV1.Assistant["providerID"] }
          | undefined
        const dynamicWorkflowModel = ctx.extra?.dynamicWorkflowModel as SessionV1.Assistant["modelID"] | undefined
        const msg = coordinatorModel
          ? undefined
          : yield* MessageV2.get({ sessionID: ctx.sessionID, messageID: ctx.messageID }).pipe(
              Effect.provideService(Database.Service, database),
              Effect.orDie,
            )
        if (msg && msg.info.role !== "assistant") return yield* Effect.fail(new Error("Not an assistant message"))
        const variant =
          (ctx.extra?.coordinatorVariant as SessionV1.Assistant["variant"] | undefined) ??
          (msg?.info.role === "assistant" ? msg.info.variant : undefined)

        const model =
          next.model ??
          (dynamicWorkflowModel && msg?.info.role === "assistant"
            ? { modelID: dynamicWorkflowModel, providerID: msg.info.providerID }
            : undefined) ??
          coordinatorModel ??
          (msg?.info.role === "assistant" ? { modelID: msg.info.modelID, providerID: msg.info.providerID } : undefined)
        if (!model) return yield* Effect.fail(new Error("Coordinator dispatcher could not resolve a parent model"))
        const ops = ctx.extra?.promptOps as TaskPromptOps
        if (!ops) return yield* Effect.fail(new Error("TaskTool requires promptOps in ctx.extra"))

        const dispatch =
          dispatchKey && dispatchRole
            ? claimCoordinatorDispatch(instance.directory, dispatchKey, dispatchRole, nextSession.id)
            : undefined
        if (dispatch && !dispatch.ok) {
          yield* sessions.remove(nextSession.id)
          return yield* Effect.fail(new Error(dispatch.reason))
        }
        const execution = dispatch?.ok
          ? getCoordinatorExecution(instance.directory, dispatch.execution_id)
          : inheritedExecution
        if (dispatch?.ok && !execution) {
          releaseCoordinatorDispatch(instance.directory, dispatchKey!, nextSession.id)
          yield* sessions.remove(nextSession.id)
          return yield* Effect.fail(new Error("Coordinator execution disappeared during dispatch claim"))
        }
        if (dispatch?.ok) {
          const workdir = path.resolve(instance.directory, dispatch.workdir)
          const relative = path.relative(path.resolve(instance.directory), workdir)
          if (relative.startsWith("..") || path.isAbsolute(relative)) {
            releaseCoordinatorDispatch(instance.directory, dispatchKey!, nextSession.id)
            yield* sessions.remove(nextSession.id)
            return yield* Effect.fail(
              new Error(`Coordinator dispatch ${dispatchKey} has a workdir outside the project`),
            )
          }
          const ready = yield* Effect.try({
            try: () => {
              const projectReal = fs.realpathSync(instance.directory)
              let existing = workdir
              while (!fs.existsSync(existing)) existing = path.dirname(existing)
              const existingReal = fs.realpathSync(existing)
              const existingRelative = path.relative(projectReal, existingReal)
              if (existingRelative.startsWith("..") || path.isAbsolute(existingRelative)) {
                throw new Error(`${existing} resolves outside the project`)
              }
              fs.mkdirSync(workdir, { recursive: true })
              if (!fs.statSync(workdir).isDirectory()) throw new Error(`${workdir} is not a directory`)
              const workdirReal = fs.realpathSync(workdir)
              const realRelative = path.relative(projectReal, workdirReal)
              if (realRelative.startsWith("..") || path.isAbsolute(realRelative)) {
                throw new Error(`${workdir} resolves outside the project`)
              }
            },
            catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
          }).pipe(
            Effect.as(undefined),
            Effect.catch((error) => Effect.succeed(error)),
          )
          if (ready) {
            releaseCoordinatorDispatch(instance.directory, dispatchKey!, nextSession.id)
            yield* sessions.remove(nextSession.id)
            return yield* Effect.fail(
              new Error(`Coordinator dispatch ${dispatchKey} could not prepare workdir: ${ready.message}`),
            )
          }
        }
        if (dispatch?.ok && dispatch.role === "reviewer") {
          const attempt = dispatch.artifact_revision
            ? readCoordinatorAttempt(execution!, dispatch.task_id, dispatch.artifact_revision)
            : undefined
          if (attempt?.status !== "committed") {
            releaseCoordinatorDispatch(instance.directory, dispatchKey!, nextSession.id)
            yield* sessions.remove(nextSession.id)
            return yield* Effect.fail(
              new Error(`Coordinator reviewer dispatch ${dispatchKey} is waiting for its committed artifact manifest`),
            )
          }
        }
        if (execution) {
          bindCoordinatorSession(execution, nextSession.id)
          setCoordinatorSessionScope({
            execution,
            session_id: nextSession.id,
            role: params.subagent_type,
            ...(dispatch?.ok ? { task_id: dispatch.task_id } : {}),
            ...(dispatch?.ok
              ? {
                  dispatch_key: dispatch.dispatch_key,
                  workdir: dispatch.workdir,
                  ...(dispatch.spec_hash ? { spec_hash: dispatch.spec_hash } : {}),
                }
              : {}),
            ...(dispatch?.ok && dispatch.artifact_revision ? { artifact_revision: dispatch.artifact_revision } : {}),
          })
        }
        const parentJob = pipelinePlanning ? yield* background.get(ctx.sessionID) : undefined
        const metadata = {
          parentSessionId: ctx.sessionID,
          sessionId: nextSession.id,
          model,
          ...(runInBackground ? { background: true } : {}),
          ...(pipelinePlanning || pipelineController ? { sessionTurnBoundary: true } : {}),
          ...(execution ? { coordinator_execution: execution.id } : {}),
          ...(pipelineController ? { coordinator_manages_planning: true } : {}),
          ...(parentJob?.metadata?.coordinator_manages_planning === true &&
          parentJob.metadata.coordinator_execution === execution?.id
            ? {
                coordinator_notification_owner: ctx.sessionID,
                coordinator_notification_key: MessageID.ascending(),
                coordinator_notification_call: ctx.callID,
              }
            : {}),
          ...(dispatchKey && dispatch?.ok
            ? {
                coordinator_dispatch: dispatchKey,
                coordinator_task: dispatch.task_id,
                coordinator_role: dispatch.role,
                ...(dispatch.artifact_revision ? { coordinator_artifact_revision: dispatch.artifact_revision } : {}),
              }
            : {}),
        }

        yield* ctx.metadata({
          title: params.description,
          metadata,
        })

        const ownership =
          dispatchKey && dispatch?.ok && execution
            ? yield* Effect.gen(function* () {
                const activeJobIDs = new Set(
                  (yield* background.list()).filter((job) => job.status === "running").map((job) => job.id),
                )
                const registered = yield* Effect.try({
                  try: () =>
                    registerCoordinatorJob({
                      execution,
                      id: nextSession.id,
                      dispatch_key: dispatchKey,
                      task_id: dispatch.task_id,
                      role: dispatch.role,
                      artifact_revision: dispatch.artifact_revision,
                      provider_id: model.providerID,
                      active_job_ids: activeJobIDs,
                    }),
                  catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
                }).pipe(
                  Effect.tapError(() =>
                    Effect.all(
                      [
                        Effect.sync(() => releaseCoordinatorDispatch(instance.directory, dispatchKey, nextSession.id)),
                        Effect.sync(() => unbindCoordinatorSession(execution, nextSession.id)),
                        sessions.remove(nextSession.id),
                      ],
                      { discard: true },
                    ),
                  ),
                )
                const confirmed = confirmCoordinatorDispatch(instance.directory, dispatchKey, nextSession.id)
                if (!confirmed) {
                  finishCoordinatorJob(
                    execution,
                    nextSession.id,
                    "cancelled",
                    "Dispatch was superseded before job start",
                    registered.owner_epoch,
                  )
                  unbindCoordinatorSession(execution, nextSession.id)
                  yield* sessions.remove(nextSession.id)
                  return yield* Effect.fail(
                    new Error(`Coordinator dispatch ${dispatchKey} was superseded before job start`),
                  )
                }
                startCoordinatorJob(execution, nextSession.id, registered.owner_epoch)
                return registered
              })
            : undefined

        // Admit corrections before extending the job: its active controller may
        // still be waiting for a planning child. Queuing the prompt itself behind
        // that whole job would let the old plan run before seeing the correction.
        const steering = pipelineController && params.task_id && ctx.extra?.coordinatorSteering === true
          ? yield* Effect.gen(function* () {
              if (!ctx.callID) return yield* Effect.fail(new Error("Workflow steering requires a tool call identity"))
              const receipt = { sessionID: ctx.sessionID, messageID: ctx.messageID, callID: ctx.callID }
              const existing = (yield* sessions.messages({ sessionID: nextSession.id })).flatMap((message) =>
                message.info.role === "user" ? message.parts.flatMap((part) => {
                  if (part.type !== "text") return []
                  const source = part.metadata?.coordinatorSteering
                  return source && typeof source === "object" &&
                    "sessionID" in source && source.sessionID === receipt.sessionID &&
                    "messageID" in source && source.messageID === receipt.messageID &&
                    "callID" in source && source.callID === receipt.callID
                    ? [{ info: message.info, part }] : []
                }) : [],
              )[0]
              if (existing && existing.part.text !== params.prompt)
                return yield* Effect.fail(new Error("Workflow steering tool call was reused with different content"))
              const admitted: SessionPrompt.PromptInput = {
                sessionID: nextSession.id,
                messageID: existing?.info.id ?? MessageID.ascending(),
                model,
                variant: next.model ? undefined : variant,
                agent: next.name,
                parts: [{
                  id: existing?.part.id ?? PartID.ascending(), type: "text", text: params.prompt,
                  metadata: { coordinatorSteering: receipt },
                }],
              }
              if (!existing) yield* ops.prompt({ ...admitted, noReply: true })
              return admitted
            })
          : undefined
        const runTask = Effect.fn("TaskTool.runTask")(function* () {
          // An extended child can finish before extend() returns to its caller.
          // Publish this invocation's delivery identity before its work can settle.
          if (metadata.coordinator_notification_owner) yield* background.updateMetadata(nextSession.id, metadata)
          const prompt = execution
            ? [
                `<!--coordinator-execution:${execution.id}-->`,
                ...(pipelinePlanning
                  ? [
                      `execution 项目根目录：${execution.project_directory}`,
                      "路径基准合同：Manifest deliverables 必须使用已澄清的绝对物理路径；任务图 outputs 一律只相对上述 execution 项目根解析一次，任务 workdir 与命令启动目录不得重新解释 outputs。",
                      "若原始相对交付路径的基准、单层目录或同名双层目录无法唯一确定，必须返回 blocked / open_questions，禁止自行选择推荐布局。",
                    ]
                  : []),
                `执行实例内部材料根目录：${execution.directory}`,
                "内部规划、审计与执行证据的 plan、artifact、log 路径必须位于该执行实例目录内；不得读写其他执行实例目录。",
                "内部材料不是用户交付物：不得把执行实例的 plan/、artifact/、log/ 或其他 .stodex 路径列入 Manifest deliverables 或任务图 outputs。用户交付物使用项目内已澄清的物理路径；outputs 仍相对 execution 项目根，不得包含 .. 或指向 .stodex。",
                "此路径区分不扩大角色写权限，也不跳过用户确认门禁；规划角色只声明交付路径，不提前生产用户交付物。",
                "",
                params.prompt,
              ].join("\n")
            : params.prompt
          const parts = steering?.parts ?? (yield* ops.resolvePromptParts(prompt))
          if (execution && (pipelinePlanning || pipelineController)) {
            const current = getCoordinatorExecution(instance.directory, execution.id)
            if (
              !current ||
              !COORDINATOR_UNFINISHED_STATUSES.includes(current.status) ||
              current.status === "cancelling"
            ) {
              return yield* Effect.fail(new Error("Static Workflow was stopped before its planning task started"))
            }
          }
          if (dispatchKey && execution) ContextProfile.enable(nextSession.id)
          const input = steering ?? {
            messageID: MessageID.ascending(),
            sessionID: nextSession.id,
            model: {
              modelID: model.modelID,
              providerID: model.providerID,
            },
            variant: next.model ? undefined : variant,
            agent: next.name,
            parts,
          }
          const completionCheck = yield* Effect.gen(function* () {
            if (execution?.review_protocol === "structured" && dispatch?.ok && dispatch.role === "reviewer") {
              return (() => Effect.sync(() => {
                const decision = readCoordinatorReviewDecision(execution, nextSession.id)
                return decision !== null && decision.dispatch_key === dispatchKey && decision.task_id === dispatch.task_id
                  ? { ok: true as const }
                  : { ok: false as const, reason: "Reviewer has not submitted its durable verdict",
                      feedback: "本次审查尚未提交正式结论。保留已经完成的检查和报告，不要重复执行整轮审查。请调用 coordinator_review_verdict，按真实结论提交 verdict、reasons 和完整 report；正文写 PASS/FAIL 不等于提交成功。若工具报错，修正参数后提交，不得编造通过结论。" }
              })) satisfies CompletionCheck.Check
            }
            if (!execution || !dispatch?.ok || dispatch.role !== "worker")
              return undefined
            const factual = readTaskGraph(execution)?.tasks.find((task) => task.id === dispatch.task_id)?.verification_mode === "factual_verification"
            const factualCheck: CompletionCheck.Check | undefined = factual ? (messages) => Effect.succeed(
              hasSuccessfulExecution(harvestToolExecutions(messages.flatMap((message) => message.parts)), WEB_TOOLS)
                ? { ok: true }
                : { ok: false, reason: "事实核查缺少成功的 webfetch/websearch 记录",
                    feedback: "保留本轮产物，在当前会话用 webfetch/websearch 实际查询并核对来源后再提交。Shell HTTP 请求不属于本任务的资料查询证据；不要重写已完成的报告或重复整轮生产。" },
            ) : undefined
            if (!flags.experimentalWorkerCompletionPlan) return factualCheck
            const { loadCompletionPlan, checkCompletion } = yield* Effect.promise(() => import("./coordinator-completion"))
            const plan = yield* Effect.tryPromise({
              try: () => loadCompletionPlan(flags.experimentalWorkerCompletionPlan!, {
                executionID: execution.id, taskID: dispatch.task_id, specHash: dispatch.spec_hash, project: instance.directory,
              }),
              catch: cause => cause instanceof Error ? cause : new Error(String(cause)),
            })
            if (!plan) return factualCheck
            return ((messages) => Effect.gen(function* () {
              const factualResult = factualCheck ? yield* factualCheck(messages) : { ok: true as const }
              if (!factualResult.ok) return factualResult
              return yield* Effect.tryPromise({
                try: () => checkCompletion(plan, messages),
                catch: cause => cause instanceof Error ? cause : new Error(String(cause)),
              })
            })) satisfies CompletionCheck.Check
          })
          const runPrompt = pipelineController && execution
            ? Effect.gen(function* () {
                // A planning handoff ends a provider turn, not the controller task.
                // Keep child delivery and subsequent turns inside this job's cancellation scope.
                const pending = new Map<string, string | undefined>()
                // Message headers and parts are persisted separately. Only a
                // durable notification part is a receipt, including partial batches.
                const admitted = new Set((yield* sessions.messages({ sessionID: nextSession.id }))
                  .filter((message) => message.info.role === "user")
                  .flatMap((message) => message.parts.filter((part) => part.type === "text" && part.text.length > 0)
                    .map((part) => `${message.info.id}:${part.id}`)))
                const delivered = new Set<string>()
                const receipts: { id: string; key: string }[] = []
                let turn = input
                while (true) {
                  const current = getCoordinatorExecution(instance.directory, execution.id)
                  if (!current || current.status === "cancelling" || !COORDINATOR_UNFINISHED_STATUSES.includes(current.status))
                    return yield* Effect.fail(new Error("Static Workflow was stopped before its planning continuation"))
                  const response = yield* ops.prompt(turn)
                  for (const receipt of receipts) {
                    delivered.add(receipt.key)
                    yield* background.updateMetadata(receipt.id, { coordinator_notification_delivered: receipt.key })
                  }
                  receipts.length = 0
                  if (response.info.role === "assistant" && response.info.error) return response
                  // Include internally dispatched coordinator_planning repairs and
                  // terminal results left undelivered by an interrupted controller.
                  for (const job of yield* background.list()) {
                    if (job.metadata?.parentSessionId !== nextSession.id ||
                      job.metadata.coordinator_execution !== execution.id ||
                      job.metadata.coordinator_notification_owner !== nextSession.id) continue
                    const key = job.metadata.coordinator_notification_key
                    if (typeof key !== "string") continue
                    if (delivered.has(key) || job.metadata.coordinator_notification_delivered === key ||
                      (job.metadata.coordinator_notification_receipt_key === key &&
                        typeof job.metadata.coordinator_notification_message === "string" &&
                        typeof job.metadata.coordinator_notification_part === "string" &&
                        admitted.has(`${job.metadata.coordinator_notification_message}:${job.metadata.coordinator_notification_part}`))) continue
                    pending.set(job.id, typeof job.metadata.coordinator_notification_call === "string"
                      ? job.metadata.coordinator_notification_call : undefined)
                  }
                  if (pending.size === 0) return response
                  yield* Effect.raceAll([...pending.keys()].map((id) => background.wait({ id })))
                  const notifications: Array<SessionPrompt.PromptInput["parts"][number]> = []
                  const messageID = MessageID.ascending()
                  for (const [id, callID] of pending) {
                    const job = yield* background.get(id)
                    if (!job) return yield* Effect.fail(new Error(`Planning task ${id} disappeared before result delivery`))
                    if (job.status === "running") continue
                    const status = job.status === "error" ? "failed" : job.status === "cancelled" ? "killed" : "completed"
                    const usage = yield* notificationUsage(SessionID.make(id), job)
                    const partID = PartID.ascending()
                    notifications.push({
                      id: partID, type: "text", synthetic: true,
                      text: renderTaskNotification({
                        taskID: id,
                        ...(callID ? { toolUseID: callID } : {}),
                        status,
                        summary: status === "failed"
                          ? `Agent "${job.title ?? id}" failed: ${job.error || "Unknown error"}`
                          : `Agent "${job.title ?? id}" ${status === "killed" ? "was stopped" : "completed"}`,
                        ...(status !== "failed" && job.output ? { result: job.output } : {}),
                        ...(status === "completed" ? { usage } : {}),
                      }),
                    })
                    const key = job.metadata?.coordinator_notification_key
                    if (typeof key === "string") {
                      receipts.push({ id, key })
                      yield* background.updateMetadata(id, {
                        coordinator_notification_receipt_key: key,
                        coordinator_notification_message: messageID,
                        coordinator_notification_part: partID,
                      })
                    }
                    pending.delete(id)
                  }
                  turn = { ...input, messageID, parts: notifications }
                }
              })
            : ops.prompt(input)
          const result = yield* (completionCheck
            ? CompletionCheck.withCheck(nextSession.id, completionCheck, runPrompt)
            : runPrompt)
          // 采集执行证据：从**运行时记录的工具调用**里提取命令原文、退出码、时间戳。
          // 这是门禁的信任根——代理无法伪造一条它没发起过的调用；而它自己写的 evidence.md
          // 只是说明材料。失败不得影响任务本身（证据是附属产物）。
          if (execution && dispatch?.ok) {
            try {
              const transcript = yield* sessions.messages({ sessionID: nextSession.id })
              persistToolExecutions({
                executionDir: execution.directory,
                taskID: dispatch.task_id,
                role: dispatch.role,
                executionID: execution.id,
                dispatchKey: dispatchKey!,
                jobID: nextSession.id,
                sessionID: nextSession.id,
                ...(dispatch.spec_hash ? { specHash: dispatch.spec_hash } : {}),
                workdir: dispatch.workdir,
                // prompt() 只保证返回最终消息；验证命令常发生在前面的工具轮次。
                // 采集完整子会话，否则 worker 真跑过命令也会被持久化成 executions: []。
                executions: harvestToolExecutions(transcript.flatMap((message) => message.parts) as never, {
                  projectDirectory: instance.directory,
                  defaultWorkdir: path.resolve(instance.directory, dispatch.workdir),
                }),
              })
            } catch (cause) {
              // 证据落盘失败不影响 worker 会话结果，但**必须留痕**：B1 门禁只接受运行时事实，
              // 记录缺失会让任务按缺少真实验证处理，持久事件用于区分采集故障与 worker 未执行命令。
              try {
                recordCoordinatorEvent(execution, {
                  type: "evidence_persist_failed",
                  task_id: dispatch.task_id,
                  role: dispatch.role,
                  detail: String(cause).slice(0, 300),
                })
              } catch {
                /* 连事件都记不上（数据库不可用）：放弃留痕，仍不影响任务结果 */
              }
            }
          }
          if (result.info.role === "assistant" && result.info.error) {
            return yield* Effect.fail(new Error(coordinatorErrorText(result.info.error)))
          }
          // The provider-turn cap or another terminal boundary may end a drain
          // before its next completion check. Never promote that as verified.
          if (completionCheck) {
            const decision = yield* completionCheck(yield* sessions.messages({ sessionID: nextSession.id }))
            if (!decision.ok) return yield* Effect.fail(new Error(`Submission verification incomplete: ${decision.reason}`))
          }
          // 取最后一个非空文本块：子代理最后一步若是工具调用（如写文件），最末文本块可能为空串，
          // 会导致后台 job 完成通知"只有标题没有内容"。
          // The submitted report can precede another turn or compaction. Recover
          // its dispatch-bound receipt from durable history, not a summary or "Done".
          const reviewParts = dispatch?.ok && dispatch.role === "reviewer"
            ? [
                ...(yield* sessions.messages({ sessionID: nextSession.id })).flatMap((message) => message.parts),
                ...result.parts,
              ]
            : result.parts
          const reviewReportPartID = dispatch?.ok && dispatch.role === "reviewer"
            ? reviewParts.flatMap((part) =>
                part.type === "tool" && part.tool === "coordinator_review_verdict" &&
                part.state.status === "completed" && part.state.metadata?.dispatchKey === dispatchKey &&
                part.state.metadata?.taskID === dispatch.task_id &&
                typeof part.state.metadata?.reviewReportPartID === "string"
                  ? [part.state.metadata.reviewReportPartID]
                  : [],
              ).at(-1)
            : undefined
          const output = (reviewReportPartID ? reviewParts : result.parts)
            .filter((item) => !reviewReportPartID || item.id === reviewReportPartID)
            .filter((item) => item.type === "text")
            .map((item) => item.text)
            .filter((text) => text?.trim())
            .at(-1)
          if (output) return output
          return yield* Effect.fail(new Error("Agent completed without output"))
        })

        const trackedRun =
          dispatchKey && execution
            ? runTask().pipe(
                Effect.onExit((exit) =>
                  Effect.gen(function* () {
                    if (Exit.isSuccess(exit)) {
                      finishCoordinatorJob(execution, nextSession.id, "completed", exit.value, ownership?.owner_epoch)
                    } else if (Cause.hasInterruptsOnly(exit.cause)) {
                      finishCoordinatorJob(
                        execution,
                        nextSession.id,
                        "cancelled",
                        "Task interrupted",
                        ownership?.owner_epoch,
                      )
                    } else {
                      finishCoordinatorJob(
                        execution,
                        nextSession.id,
                        "error",
                        coordinatorErrorText(Cause.squash(exit.cause)),
                        ownership?.owner_epoch,
                      )
                    }

                    yield* Effect.gen(function* () {
                      const transcript = yield* sessions.messages({ sessionID: nextSession.id })
                      const assistants = transcript.filter(
                        (message): message is typeof message & { info: SessionV1.Assistant } =>
                          message.info.role === "assistant",
                      )
                      const tools = transcript
                        .flatMap((message) => message.parts)
                        .filter((part) => part.type === "tool")
                      const total = yield* sessions.get(nextSession.id)
                      const toolUsage = tools.reduce<Record<string, number>>((total, part) => {
                        total[part.tool] = (total[part.tool] ?? 0) + 1
                        return total
                      }, {})
                      const reads = tools.filter((part) => part.tool === "read" && part.state.status === "completed")
                      recordCoordinatorJobUsage(execution, {
                        job_id: nextSession.id,
                        model_turns: assistants.length,
                        tokens_input: total.tokens?.input ?? 0,
                        tokens_output: total.tokens?.output ?? 0,
                        tokens_reasoning: total.tokens?.reasoning ?? 0,
                        tokens_cache_read: total.tokens?.cache.read ?? 0,
                        tokens_cache_write: total.tokens?.cache.write ?? 0,
                        cost: total.cost ?? 0,
                        tool_calls: tools.length,
                        read_calls: reads.length,
                        read_bytes: reads.reduce(
                          (total, part) =>
                            total +
                            (part.state.status === "completed" && typeof part.state.output === "string"
                              ? Buffer.byteLength(part.state.output)
                              : 0),
                          0,
                        ),
                        tool_usage: toolUsage,
                        context_profile: ContextProfile.take(nextSession.id),
                      })
                    }).pipe(
                      Effect.catchCause((cause) =>
                        Effect.sync(() => {
                          ContextProfile.take(nextSession.id)
                          recordCoordinatorEvent(execution, {
                            type: "job_usage_persist_failed",
                            job_id: nextSession.id,
                            detail: String(cause).slice(0, 300),
                          })
                        }),
                      ),
                      Effect.forkIn(scope, { startImmediately: true }),
                    )
                  }),
                ),
              )
            : runTask()
        const inject = Effect.fn("TaskTool.injectBackgroundResult")(function* (info: BackgroundJob.Info) {
          // Ownership survives controller cancellation: a late child must never
          // fall back to an untracked prompt and resurrect the stopped controller.
          if (metadata.coordinator_notification_owner) return
          const status =
            info.status === "completed"
              ? "completed"
              : info.status === "error"
                ? "failed"
                : info.status === "cancelled"
                  ? "killed"
                  : undefined
          const notificationVersion = info.completed_at ?? info.started_at
          if (!status || notified.get(info.id) === notificationVersion) return
          const usage = yield* notificationUsage(nextSession.id, info)
          if (notified.get(info.id) === notificationVersion) return
          notified.set(info.id, notificationVersion)
          const currentParent = yield* sessions.get(ctx.sessionID)
          if (execution && (pipelinePlanning || pipelineController)) {
            const current = getCoordinatorExecution(instance.directory, execution.id)
            if (
              !current ||
              current.status === "cancelling" ||
              !COORDINATOR_UNFINISHED_STATUSES.includes(current.status)
            )
              return
          }
          yield* ops
            .prompt({
              sessionID: ctx.sessionID,
              agent: currentParent.agent ?? ctx.agent,
              variant,
              parts: [
                {
                  type: "text",
                  synthetic: true,
                  text: renderTaskNotification({
                    taskID: nextSession.id,
                    ...(ctx.callID ? { toolUseID: ctx.callID } : {}),
                    status,
                    summary:
                      status === "completed"
                        ? `Agent "${params.description}" completed`
                        : status === "failed"
                          ? `Agent "${params.description}" failed: ${info.error || "Unknown error"}`
                          : `Agent "${params.description}" was stopped`,
                    ...(status !== "failed" && info.output ? { result: info.output } : {}),
                    ...(status === "completed" ? { usage } : {}),
                  }),
                },
              ],
            })
            .pipe(Effect.ignore, Effect.forkIn(scope, { startImmediately: true }))
        })

        const notify = Effect.fn("TaskTool.notifyBackgroundResult")(function* (jobID: string) {
          yield* background.wait({ id: jobID }).pipe(
            Effect.flatMap((result) => {
              if (!result.info) return Effect.void
              return inject(result.info)
            }),
            Effect.forkIn(scope, { startImmediately: true }),
          )
        })

        if (yield* background.extend({ id: nextSession.id, run: trackedRun })) {
          if (metadata.coordinator_notification_owner) yield* background.updateMetadata(nextSession.id, metadata)
          return {
            title: params.description,
            metadata: {
              ...metadata,
              ...(steering ? { coordinatorSteeringMessageID: steering.messageID } : {}),
              background: true,
              jobId: nextSession.id,
            },
            output: renderOutput({
              sessionID: nextSession.id,
              state: "running",
              summary: "Background task updated",
              text: BACKGROUND_UPDATED,
            }),
          }
        }

        const jobTitle =
          dispatchKey && !params.description.startsWith(`[${dispatchKey}]`)
            ? `[${dispatchKey}] ${params.description}`
            : params.description

        if (runInBackground) yield* sessionStatus.set(nextSession.id, { type: "busy" })

        const info = yield* background
          .start({
            id: nextSession.id,
            type: id,
            title: jobTitle,
            metadata,
            onPromote:
              programmatic || pipelineController
                ? Effect.void
                : Effect.all([
                    ctx.metadata({
                      title: params.description,
                      metadata: { ...metadata, background: true, jobId: nextSession.id },
                    }),
                    notify(nextSession.id),
                  ]),
            run: trackedRun.pipe(
              Effect.ensuring(runInBackground ? sessionStatus.set(nextSession.id, { type: "idle" }) : Effect.void),
              Effect.onInterrupt(() => ops.cancel(nextSession.id)),
            ),
          })
          .pipe(
            Effect.tapError((error) =>
              Effect.all(
                [
                  runInBackground ? sessionStatus.set(nextSession.id, { type: "idle" }) : Effect.void,
                  dispatchKey
                    ? Effect.sync(() =>
                        releaseCoordinatorDispatch(instance.directory, dispatchKey, nextSession.id),
                      ).pipe(Effect.ignore)
                    : Effect.void,
                  dispatchKey && execution
                    ? Effect.sync(() =>
                        finishCoordinatorJob(
                          execution,
                          nextSession.id,
                          "error",
                          coordinatorErrorText(error),
                          ownership?.owner_epoch,
                        ),
                      )
                    : Effect.void,
                ],
                { discard: true },
              ),
            ),
          )

        if (dispatchKey && execution) {
          yield* Effect.gen(function* () {
            while (true) {
              yield* Effect.sleep(2_000)
              const heartbeat = heartbeatCoordinatorJob(execution, info.id, ownership?.owner_epoch)
              if (!heartbeat.active) return
              if (!heartbeat.cancel_requested) continue
              yield* background.cancel(info.id)
              return
            }
          }).pipe(Effect.forkIn(scope, { startImmediately: true }))
        }

        function backgroundResult() {
          return {
            title: params.description,
            metadata: {
              ...metadata,
              ...(steering ? { coordinatorSteeringMessageID: steering.messageID } : {}),
              background: true,
              jobId: info.id,
            },
            output: renderOutput({
              sessionID: nextSession.id,
              state: "running",
              summary: `Agent "${params.description}" started in the background`,
              text: BACKGROUND_STARTED,
            }),
          }
        }

        if (runInBackground) {
          if (!programmatic && !pipelineController) yield* notify(info.id)
          return backgroundResult()
        }

        const runCancel = yield* EffectBridge.make()
        const cancel = ops.cancel(nextSession.id)

        function onAbort() {
          runCancel.fork(cancel)
        }

        return yield* Effect.acquireUseRelease(
          Effect.sync(() => {
            ctx.abort.addEventListener("abort", onAbort)
          }),
          () =>
            Effect.gen(function* () {
              const result = yield* Effect.raceFirst(
                background.wait({ id: nextSession.id }).pipe(Effect.map((waited) => waited.info)),
                background.waitForPromotion(nextSession.id),
              )
              if (result?.metadata?.background === true) return backgroundResult()
              if (result?.status === "error") return yield* Effect.fail(new Error(result.error ?? "Task failed"))
              if (result?.status === "cancelled") return yield* Effect.fail(new Error("Task cancelled"))
              return {
                title: params.description,
                metadata,
                output: renderOutput({ sessionID: nextSession.id, state: "completed", text: result?.output ?? "" }),
              }
            }),
          (_, exit) =>
            Effect.gen(function* () {
              if (Exit.hasInterrupts(exit))
                yield* Effect.all([cancel, background.cancel(nextSession.id)], { discard: true })
            }).pipe(
              Effect.ensuring(
                Effect.sync(() => {
                  ctx.abort.removeEventListener("abort", onAbort)
                }),
              ),
            ),
        )
      })
      // Permission approval stays outside the execution lock. A planning/controller
      // launch returns after registration, without waiting for its model work.
      return yield* (pipelineController || pipelinePlanning) && inheritedExecution
        ? pipelinePlanning && ctx.extra?.coordinatorPlanningLock === inheritedExecution.id
          ? launch
          : withCoordinatorProcessLock(inheritedExecution)(launch)
        : launch
    })

    return {
      description: flags.experimentalBackgroundSubagents
        ? [DESCRIPTION, BACKGROUND_DESCRIPTION].join("\n\n")
        : DESCRIPTION,
      parameters: Parameters,
      jsonSchema: flags.experimentalBackgroundSubagents ? undefined : ToolJsonSchema.fromSchema(BaseParameters),
      execute: (params: Schema.Schema.Type<typeof Parameters>, ctx: Tool.Context): Effect.Effect<
        Tool.ExecuteResult<Effect.Success<ReturnType<typeof run>>["metadata"]>
      > =>
        run(params, ctx).pipe(Effect.orDie),
    }
  }),
)

function staticWorkflowExecutionID(metadata: Session.Info["metadata"]) {
  const workflow =
    metadata?.staticWorkflow && typeof metadata.staticWorkflow === "object" && !Array.isArray(metadata.staticWorkflow)
      ? (metadata.staticWorkflow as Record<string, unknown>)
      : undefined
  return typeof workflow?.executionID === "string" ? workflow.executionID : undefined
}
