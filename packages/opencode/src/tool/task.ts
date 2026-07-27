import * as Tool from "./tool"
import DESCRIPTION from "./task.txt"
import { ToolJsonSchema } from "./json-schema"
import { SessionV1 } from "@opencode-ai/core/v1/session"
import { BackgroundJob } from "@/background/job"
import { Session } from "@/session/session"
import { SessionID, MessageID } from "../session/schema"
import { MessageV2 } from "../session/message-v2"
import { Agent } from "../agent/agent"
import { deriveSubagentSessionPermission } from "../agent/subagent-permissions"
import type { SessionPrompt } from "../session/prompt"
import { Config } from "@/config/config"
import { Cause, Effect, Exit, Schema, Scope } from "effect"
import { EffectBridge } from "@/effect/bridge"
import { RuntimeFlags } from "@/effect/runtime-flags"
import { ContextProfile } from "@/session/context-profile"
import { SessionStatus } from "@/session/status"
import type { ModelCapacity } from "./model-capacity"
import { Database } from "@opencode-ai/core/database/database"
import { InstanceState } from "@/effect/instance-state"
import { harvestToolExecutions, persistToolExecutions } from "./coordinator-evidence"
import {
  bindCoordinatorSession,
  claimCoordinatorDispatch,
  confirmCoordinatorDispatch,
  coordinatorSessionCanControl,
  createCoordinatorExecution,
  finishCoordinatorJob,
  getCoordinatorExecution,
  heartbeatCoordinatorJob,
  registerCoordinatorJob,
  readCoordinatorAttempt,
  recordCoordinatorEvent,
  recordCoordinatorJobUsage,
  releaseCoordinatorDispatch,
  resolveCoordinatorExecution,
  unbindCoordinatorSession,
  startCoordinatorJob,
  setCoordinatorSessionScope,
  submitCoordinatorReviewDecision,
  type DispatchRole,
} from "./coordinator-state"

export interface TaskPromptOps {
  cancel(sessionID: SessionID): Effect.Effect<void>
  resolvePromptParts(template: string): Effect.Effect<SessionPrompt.PromptInput["parts"]>
  prompt(input: SessionPrompt.PromptInput): ReturnType<SessionPrompt.Interface["prompt"]>
}

const id = "task"
const BACKGROUND_DESCRIPTION = [
  "Background mode: background=true launches the subagent asynchronously and returns immediately.",
  "Foreground is the default; use it when you need the result before continuing.",
  "Use background only for independent work that can run while you continue elsewhere.",
  "You will be notified automatically when it finishes.",
].join(" ")
const BACKGROUND_STARTED = [
  "The task is working in the background. You will be notified automatically when it finishes.",
  "DO NOT sleep, poll for progress, ask the task for status, or duplicate this task's work — avoid working with the same files or topics it is using.",
  "Work on non-overlapping tasks, or briefly tell the user what you launched and end your response.",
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

function coordinatorCapsuleToolRules(
  execution: ReturnType<typeof getCoordinatorExecution> | null,
  role: DispatchRole | undefined,
  prompt: string,
) {
  if (execution?.context_protocol !== "capsule_v1" || !role || role === "architect") return []
  const profile =
    /<!--coordinator-tool-profile:([^>]+)-->/.exec(prompt)?.[1] ??
    (role === "reviewer" ? "review_light" : "worker_code")
  const factual = profile.includes("factual")
  const verification = profile.startsWith("verification")
  const fullReview = profile.startsWith("review_full")
  const worker = role === "worker"
  const allow = (permission: string) => ({ permission, pattern: "*", action: "allow" as const })
  return [
    { permission: "*", pattern: "*", action: "deny" as const },
    allow("coordinator_capsule"),
    ...(worker || fullReview ? [allow("coordinator_context_fetch")] : []),
    ...(worker && !verification ? [allow("apply_patch")] : []),
    ...(worker || fullReview ? [allow("bash")] : []),
    ...(fullReview ? [allow("coordinator_review_verdict")] : []),
    ...(factual ? [allow("webfetch"), allow("websearch")] : []),
  ]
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

    const run = Effect.fn("TaskTool.execute")(function* (
      params: Schema.Schema.Type<typeof Parameters>,
      ctx: Tool.Context,
    ) {
      const cfg = yield* config.get()
      const instance = yield* InstanceState.context
      const runInBackground = params.background === true
      const programmatic = ctx.extra?.coordinatorProgrammatic === true
      const capacity = ctx.extra?.coordinatorCapacity as ModelCapacity.Reservation | undefined
      const dispatchKey = /^<!--dispatch:([^>\s]+)-->/.exec(params.prompt)?.[1]
      const dispatchRole: DispatchRole | undefined =
        params.subagent_type === "worker" || params.subagent_type === "reviewer" || params.subagent_type === "architect"
          ? params.subagent_type
          : undefined
      if (dispatchKey && !programmatic) {
        return yield* Effect.fail(
          new Error("Coordinator dispatches may only be claimed by the programmatic Dispatcher"),
        )
      }
      if (runInBackground && !flags.experimentalBackgroundSubagents && !programmatic) {
        return yield* Effect.fail(
          new Error("Background subagents require OPENCODE_EXPERIMENTAL_BACKGROUND_SUBAGENTS=true"),
        )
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

      const next = yield* agent.get(params.subagent_type)
      if (!next) {
        return yield* Effect.fail(new Error(`Unknown agent type: ${params.subagent_type} is not a valid agent type`))
      }
      if (dispatchKey && !dispatchRole) {
        return yield* Effect.fail(
          new Error(`Coordinator dispatch ${dispatchKey} has invalid role ${params.subagent_type}`),
        )
      }
      if (dispatchKey && params.task_id) {
        return yield* Effect.fail(new Error("Coordinator dispatches must start a fresh task session"))
      }

      const programmaticExecution =
        dispatchKey && ctx.extra?.coordinatorProgrammatic === true
          ? getCoordinatorExecution(instance.directory, dispatchKey.split("/")[0] ?? "")
          : null
      if (programmaticExecution && !coordinatorSessionCanControl(programmaticExecution, ctx.sessionID)) {
        return yield* Effect.fail(new Error("Coordinator programmatic dispatch requires an execution control session"))
      }
      const inheritedExecution =
        programmaticExecution ??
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
          : null)
      if (dispatchKey && !inheritedExecution) {
        return yield* Effect.fail(new Error("Coordinator dispatch requires a bound execution session"))
      }
      if (dispatchKey && inheritedExecution && !dispatchKey.startsWith(`${inheritedExecution.id}/`)) {
        return yield* Effect.fail(new Error("Coordinator dispatch belongs to another execution"))
      }

      const session = params.task_id
        ? yield* sessions.get(SessionID.make(params.task_id)).pipe(Effect.catchCause(() => Effect.succeed(undefined)))
        : undefined
      const parent = yield* sessions.get(ctx.sessionID)
      const childPermission = deriveSubagentSessionPermission({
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
      const coordinatorToolRules = coordinatorCapsuleToolRules(inheritedExecution, dispatchRole, params.prompt)
      const nextSession =
        session ??
        (yield* sessions.create({
          parentID: ctx.sessionID,
          title: params.description + ` (@${next.name} subagent)`,
          agent: next.name,
          permission: [
            ...childPermission,
            ...childToolDenies.filter(
              (deny) =>
                !childPermission.some(
                  (rule) =>
                    rule.permission === deny.permission && rule.pattern === deny.pattern && rule.action === deny.action,
                ),
            ),
            ...coordinatorToolRules,
          ],
        }))

      const coordinatorModel = ctx.extra?.coordinatorModel as
        | { modelID: SessionV1.Assistant["modelID"]; providerID: SessionV1.Assistant["providerID"] }
        | undefined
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
          ...(dispatch?.ok && dispatch.artifact_revision ? { artifact_revision: dispatch.artifact_revision } : {}),
        })
      }
      const metadata = {
        parentSessionId: ctx.sessionID,
        sessionId: nextSession.id,
        model,
        ...(runInBackground ? { background: true } : {}),
        ...(execution ? { coordinator_execution: execution.id } : {}),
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

      const runTask = Effect.fn("TaskTool.runTask")(function* () {
        const prompt = execution
          ? [
              `<!--coordinator-execution:${execution.id}-->`,
              `执行实例产物根目录：${execution.directory}`,
              "本任务的 plan、artifact 和 log 路径必须位于该目录内；不得读写其他执行实例目录。",
              "",
              params.prompt,
            ].join("\n")
          : params.prompt
        const parts = yield* ops.resolvePromptParts(prompt)
        const lightReview =
          execution?.context_protocol === "capsule_v1" &&
          dispatch?.ok === true &&
          dispatch.role === "reviewer" &&
          params.prompt.includes("<!--coordinator-review-mode:light-->")
        if (dispatchKey && execution) ContextProfile.enable(nextSession.id)
        const result = yield* ops.prompt({
          messageID: MessageID.ascending(),
          sessionID: nextSession.id,
          model: {
            modelID: model.modelID,
            providerID: model.providerID,
          },
          variant: next.model ? undefined : variant,
          agent: next.name,
          parts,
          ...(lightReview
            ? {
                format: {
                  type: "json_schema" as const,
                  schema: {
                    type: "object",
                    properties: {
                      verdict: {
                        type: "string",
                        enum: ["pass", "fail", "invalid_spec", "insufficient_context"],
                      },
                      reasons: { type: "array", items: { type: "string" } },
                      report: { type: "string" },
                    },
                    required: ["verdict", "reasons", "report"],
                    additionalProperties: false,
                  },
                  retryCount: 0,
                },
              }
            : {}),
        })
        const structured =
          lightReview && result.info.role === "assistant" && result.info.structured
            ? (result.info.structured as Record<string, unknown>)
            : undefined
        const verdict = structured?.verdict
        const reasons = structured?.reasons
        const report = structured?.report
        if (lightReview) {
          if (
            (verdict !== "pass" &&
              verdict !== "fail" &&
              verdict !== "invalid_spec" &&
              verdict !== "insufficient_context") ||
            !Array.isArray(reasons) ||
            !reasons.every((reason) => typeof reason === "string") ||
            typeof report !== "string"
          ) {
            throw new Error("Light reviewer returned invalid structured output")
          }
          submitCoordinatorReviewDecision({
            project_directory: instance.directory,
            session_id: nextSession.id,
            verdict,
            reasons,
          })
        }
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
              sessionID: nextSession.id,
              // prompt() 只保证返回最终消息；验证命令常发生在前面的工具轮次。
              // 采集完整子会话，否则 worker 真跑过命令也会被持久化成 executions: []。
              executions: harvestToolExecutions(transcript.flatMap((message) => message.parts) as never),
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
        // 取最后一个非空文本块：子代理最后一步若是工具调用（如写文件），最末文本块可能为空串，
        // 会导致后台 job 完成通知"只有标题没有内容"。
        return lightReview && typeof report === "string"
          ? report
          : (result.parts
              .filter((item) => item.type === "text")
              .map((item) => item.text)
              .filter((text) => text?.trim())
              .at(-1) ?? "")
      })

      const trackedRun =
        dispatchKey && execution
          ? runTask().pipe(
              Effect.ensuring(
                Effect.gen(function* () {
                  const transcript = yield* sessions.messages({ sessionID: nextSession.id })
                  const assistants = transcript.filter(
                    (message): message is typeof message & { info: SessionV1.Assistant } =>
                      message.info.role === "assistant",
                  )
                  const tools = transcript.flatMap((message) => message.parts).filter((part) => part.type === "tool")
                  const usage = assistants.reduce(
                    (total, message) => ({
                      tokens_input: total.tokens_input + message.info.tokens.input,
                      tokens_output: total.tokens_output + message.info.tokens.output,
                      tokens_reasoning: total.tokens_reasoning + message.info.tokens.reasoning,
                      tokens_cache_read: total.tokens_cache_read + message.info.tokens.cache.read,
                      tokens_cache_write: total.tokens_cache_write + message.info.tokens.cache.write,
                      cost: total.cost + message.info.cost,
                    }),
                    {
                      tokens_input: 0,
                      tokens_output: 0,
                      tokens_reasoning: 0,
                      tokens_cache_read: 0,
                      tokens_cache_write: 0,
                      cost: 0,
                    },
                  )
                  const toolUsage = tools.reduce<Record<string, number>>((total, part) => {
                    total[part.tool] = (total[part.tool] ?? 0) + 1
                    return total
                  }, {})
                  const reads = tools.filter((part) => part.tool === "read" && part.state.status === "completed")
                  recordCoordinatorJobUsage(execution, {
                    job_id: nextSession.id,
                    model_turns: assistants.length,
                    ...usage,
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
                ),
              ),
              Effect.onExit((exit) =>
                Effect.sync(() => {
                  if (Exit.isSuccess(exit)) {
                    finishCoordinatorJob(execution, nextSession.id, "completed", exit.value, ownership?.owner_epoch)
                    return
                  }
                  if (Cause.hasInterruptsOnly(exit.cause)) {
                    finishCoordinatorJob(
                      execution,
                      nextSession.id,
                      "cancelled",
                      "Task interrupted",
                      ownership?.owner_epoch,
                    )
                    return
                  }
                  finishCoordinatorJob(
                    execution,
                    nextSession.id,
                    "error",
                    coordinatorErrorText(Cause.squash(exit.cause)),
                    ownership?.owner_epoch,
                  )
                }),
              ),
            )
          : runTask()
      const capacityRun = capacity
        ? trackedRun.pipe(
            Effect.tap(() => capacity.release("success")),
            Effect.tapCause(() => capacity.release("failure")),
          )
        : trackedRun

      const inject = Effect.fn("TaskTool.injectBackgroundResult")(function* (
        state: "completed" | "error",
        text: string,
      ) {
        const currentParent = yield* sessions.get(ctx.sessionID)
        yield* ops
          .prompt({
            sessionID: ctx.sessionID,
            agent: currentParent.agent ?? ctx.agent,
            variant,
            parts: [
              {
                type: "text",
                synthetic: true,
                text: renderOutput({
                  sessionID: nextSession.id,
                  state,
                  summary:
                    state === "completed"
                      ? `Background task completed: ${params.description}`
                      : `Background task failed: ${params.description}`,
                  text,
                }),
              },
            ],
          })
          .pipe(Effect.ignore, Effect.forkIn(scope, { startImmediately: true }))
      })

      const notify = Effect.fn("TaskTool.notifyBackgroundResult")(function* (jobID: string) {
        yield* background.wait({ id: jobID }).pipe(
          Effect.flatMap((result) => {
            if (result.info?.status === "completed") return inject("completed", result.info.output ?? "")
            if (result.info?.status === "error") return inject("error", result.info.error ?? "")
            return Effect.void
          }),
          Effect.forkIn(scope, { startImmediately: true }),
        )
      })

      if (yield* background.extend({ id: nextSession.id, run: capacityRun })) {
        return {
          title: params.description,
          metadata: {
            ...metadata,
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
          onPromote: programmatic
            ? Effect.void
            : Effect.all([
                ctx.metadata({
                  title: params.description,
                  metadata: { ...metadata, background: true, jobId: nextSession.id },
                }),
                notify(nextSession.id),
              ]),
          run: capacityRun.pipe(
            Effect.ensuring(runInBackground ? sessionStatus.set(nextSession.id, { type: "idle" }) : Effect.void),
            Effect.onInterrupt(() =>
              Effect.all([ops.cancel(nextSession.id), capacity ? capacity.release("failure") : Effect.void], {
                discard: true,
              }),
            ),
          ),
        })
        .pipe(
          Effect.tapError((error) =>
            Effect.all(
              [
                runInBackground ? sessionStatus.set(nextSession.id, { type: "idle" }) : Effect.void,
                dispatchKey
                  ? Effect.sync(() => releaseCoordinatorDispatch(instance.directory, dispatchKey, nextSession.id)).pipe(
                      Effect.ignore,
                    )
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
        const pressureSignals = new Set<number>()
        yield* Effect.gen(function* () {
          while (true) {
            yield* Effect.sleep(2_000)
            if (capacity && !(yield* capacity.heartbeat())) {
              yield* background.cancel(info.id)
              return
            }
            const retry = yield* sessionStatus.get(nextSession.id)
            if (capacity && isCapacityPressure(retry) && !pressureSignals.has(retry.next)) {
              pressureSignals.add(retry.next)
              yield* capacity.pressure(retry.next)
            }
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
            background: true,
            jobId: info.id,
          },
          output: renderOutput({
            sessionID: nextSession.id,
            state: "running",
            summary: "Background task started",
            text: BACKGROUND_STARTED,
          }),
        }
      }

      if (runInBackground) {
        if (!programmatic) yield* notify(info.id)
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

    return {
      description: flags.experimentalBackgroundSubagents
        ? [DESCRIPTION, BACKGROUND_DESCRIPTION].join("\n\n")
        : DESCRIPTION,
      parameters: Parameters,
      jsonSchema: flags.experimentalBackgroundSubagents ? undefined : ToolJsonSchema.fromSchema(BaseParameters),
      execute: (params: Schema.Schema.Type<typeof Parameters>, ctx: Tool.Context) =>
        run(params, ctx).pipe(Effect.orDie),
    }
  }),
)

function isCapacityPressure(
  status: SessionStatus.Info,
): status is Extract<SessionStatus.Info, { readonly type: "retry" }> {
  if (status.type !== "retry") return false
  const message = status.message.toLowerCase()
  return (
    message.includes("rate limit") ||
    message.includes("too many requests") ||
    message.includes("overloaded") ||
    message.includes("concurrency")
  )
}
