export * as StaticTaskObserver from "./static-task-observer"

import path from "node:path"
import { statSync } from "node:fs"
import { Effect, Schema } from "effect"
import { BackgroundJob } from "@opencode-ai/core/background-job"
import { Database } from "@opencode-ai/core/database/database"
import { Location } from "@opencode-ai/core/location"
import { SessionStore } from "@opencode-ai/core/session/store"
import { SessionSchema } from "@opencode-ai/core/session/schema"
import { LegacySessionHistory } from "@opencode-ai/core/session/legacy-history"
import { TaskOutputTool } from "@opencode-ai/core/tool/task-output"
import { TaskStopTool } from "@opencode-ai/core/tool/task-stop"
import { Tool } from "@opencode-ai/core/tool/tool"
import { ToolOutputStore } from "@opencode-ai/core/tool-output-store"
import { InstanceRef, WorkspaceRef } from "@/effect/instance-ref"
import { Project } from "@/project/project"
import { openCoordinatorDatabase } from "#coordinator-database"
import type { TaskGraph } from "./coordinator-state"

export const make = Effect.fn("StaticTaskObserver.make")(function* (input: {
  background: BackgroundJob.Interface
  location: Location.Info
  project: Project.Interface
}): Effect.fn.Return<
  { TaskOutput: Tool.AnyTool; TaskStop: Tool.AnyTool },
  never,
  SessionStore.Service | Database.Service | ToolOutputStore.Service | BackgroundJob.Service
> {
  const sessions = yield* SessionStore.Service
  const database = yield* Database.Service
  const outputs = yield* ToolOutputStore.Service
  const ordinaryOutput = yield* TaskOutputTool.make
  const ordinaryStop = yield* TaskStopTool.make
  const makeTool = (stop: boolean): Tool.AnyTool =>
    Tool.make({
      description: Tool.definition(stop ? "TaskStop" : "TaskOutput", stop ? ordinaryStop : ordinaryOutput).description,
      searchHint: stop ? "stop background shell monitor subagent" : "read subagent task output",
      input: stop ? TaskStopTool.Input : TaskOutputTool.Input,
      output: Schema.Struct({
        structured: Schema.Unknown,
        content: Schema.Array(Schema.Struct({ type: Schema.Literal("text"), text: Schema.String })),
      }),
      structured: Schema.Unknown,
      toStructuredOutput: ({ output }) => output.structured,
      toModelOutput: ({ output }) => output.content,
      execute: (args: { task_id: string; block?: boolean; timeout?: number }, context) =>
        Effect.gen(function* () {
          const child = Schema.is(SessionSchema.ID)(args.task_id) ? yield* sessions.get(args.task_id) : undefined
          const workflow = child?.metadata?.staticWorkflow
          const executionID =
            workflow &&
            typeof workflow === "object" &&
            "executionID" in workflow &&
            typeof workflow.executionID === "string"
              ? workflow.executionID
              : undefined
          const call = {
            type: "tool-call" as const,
            id: context.toolCallID,
            name: stop ? "TaskStop" : "TaskOutput",
            input: args,
          }
          if (!child || executionID === undefined) {
            const result = yield* Tool.settle(stop ? ordinaryStop : ordinaryOutput, call, context)
            return { structured: result.structured, content: result.content.filter((part) => part.type === "text") }
          }
          // A task ID is not a capability: callers may only observe/stop their own descendants.
          const ancestors = new Set<string>()
          const lineage = new Set<string>()
          let parentID = child.parentID
          while (parentID && !lineage.has(parentID)) {
            lineage.add(parentID)
            if (!ancestors.has(context.sessionID)) ancestors.add(parentID)
            parentID = (yield* sessions.get(parentID))?.parentID
          }
          if (!ancestors.has(context.sessionID) || child.location.directory !== input.location.directory)
            return yield* new Tool.Failure({ message: `Unknown task: ${args.task_id}` })
          const project = yield* input.project.get(input.location.project.id)
          if (!project) return yield* new Tool.Failure({ message: "Task project is unavailable" })
          return yield* Effect.gen(function* () {
            const current = yield* input.background.get(child.id)
            if (current) {
              const owner = current.metadata?.parentSessionId
              if (
                current.metadata?.sessionId !== child.id ||
                current.metadata?.coordinator_execution !== executionID ||
                typeof owner !== "string" ||
                !ancestors.has(owner)
              )
                return yield* new Tool.Failure({ message: `Unknown task: ${args.task_id}` })
            }
            const snapshot = stop ? undefined : yield* workflowProgress(input.location.directory, executionID, lineage, context.sessionID, child.id)
            const saved = current
              ? undefined
              : yield* durableTask(database, child, input.location.directory, executionID)
            if (saved?.status === "running" && (stop || (args.block ?? true)))
              return yield* new Tool.Failure({
                message: `Task ${child.id} has no live execution owner in this process. TaskOutput does not resume work; no execution was stopped.`,
              })
            const owned = (job: BackgroundJob.Info | undefined) => {
              if (!job) return
              if (
                current &&
                (job.metadata?.sessionId !== child.id ||
                  job.metadata?.coordinator_execution !== executionID ||
                  typeof job.metadata?.parentSessionId !== "string" ||
                  !ancestors.has(job.metadata.parentSessionId))
              )
                return
              return {
                ...job,
                metadata: { ...job.metadata, sessionID: context.sessionID, parentSessionId: context.sessionID },
              }
            }
            const jobs: BackgroundJob.Interface = {
              ...input.background,
              get: (id) =>
                id === child.id
                  ? current
                    ? input.background.get(id).pipe(Effect.map(owned))
                    : Effect.succeed(owned(saved))
                  : Effect.succeed(undefined),
              wait: (request) =>
                input.background.wait(request).pipe(Effect.map((result) => ({ ...result, info: owned(result.info) }))),
              retrySettlement: (id) => input.background.retrySettlement(id).pipe(Effect.map(owned)),
              updateMetadata: (id, metadata) =>
                current
                  ? input.background.updateMetadata(id, metadata).pipe(Effect.map(owned))
                  : Effect.succeed(owned(saved)),
            }
            const tool = yield* Effect.gen(function* () {
              if (stop) return yield* TaskStopTool.make
              return yield* TaskOutputTool.make
            }).pipe(
              Effect.provideService(BackgroundJob.Service, jobs),
              Effect.provideService(Database.Service, database),
              Effect.provideService(ToolOutputStore.Service, outputs),
            )
            const result = yield* Tool.settle(tool, call, context)
            // Only the owning conversation gets the whole-workflow view. A nested
            // task observer retains its existing descendant-only output scope.
            if (!stop && Schema.is(TaskOutputTool.Output)(result.structured) && result.structured.task &&
              (snapshot?.root_session_id === context.sessionID ||
                (!snapshot && current?.metadata?.coordinator_manages_planning === true && result.structured.retrieval_status !== "success"))) {
              const progress = ["<workflow_progress>",
                ...(saved?.status === "running" ? ["当前进程没有此任务的执行 owner；以下仅为保存状态，不能据此断言任务仍在实际运行。"] : []),
                snapshot?.text ?? "Static Workflow 进度快照不可用：未找到持久化执行记录，无法确认已完成任务数与当前阶段。",
                "</workflow_progress>"].join("\n")
              return {
                structured: {
                  ...result.structured,
                  metadata: { ...result.structured.metadata, sessionResponseBoundary: true },
                  task: { ...result.structured.task, output: [result.structured.task.output, progress].filter(Boolean).join("\n\n") },
                },
                content: [...result.content.filter((part) => part.type === "text"), { type: "text" as const, text: progress }],
              }
            }
            return { structured: result.structured, content: result.content.filter((part) => part.type === "text") }
          }).pipe(
            Effect.provideService(InstanceRef, {
              directory: input.location.directory,
              worktree: project.worktree,
              project,
            }),
            Effect.provideService(WorkspaceRef, input.location.workspaceID),
          )
        }).pipe(
          Effect.mapError((error) =>
            error instanceof Tool.Failure ? error : new Tool.Failure({ message: String(error) }),
          ),
        ),
    })
  return { TaskOutput: makeTool(false), TaskStop: makeTool(true) }
})

export const workflowProgress = Effect.fn("StaticTaskObserver.workflowProgress")(function* (
  directory: string, executionID: string, lineage: Set<string>, caller: string, taskID: string,
) {
  const { readRuntimeFile } = yield* Effect.promise(() => import("./coordinator-state"))
  return yield* Effect.try({
    try: () => {
      const filename = path.join(directory, ".stodex/local/coordinator.sqlite")
      if (!statSync(filename, { throwIfNoEntry: false })) return
      const database = openCoordinatorDatabase(filename, { readonly: true })
      try {
        database.exec("BEGIN")
        const execution = database.statement("SELECT root_session_id, label, status FROM coordinator_execution WHERE id = ?")
          .get<{ root_session_id: string; label: string | null; status: string }>(executionID)
        if (!execution) return
        if (!lineage.has(execution.root_session_id)) throw new Tool.Failure({ message: `Unknown task: ${taskID}` })
        if (execution.root_session_id !== caller) return { root_session_id: execution.root_session_id, text: "" }
        const published = database.statement("SELECT data FROM coordinator_task_graph WHERE execution_id = ?")
          .get<{ data: string }>(executionID)
        const graph = published ? JSON.parse(published.data) as TaskGraph : undefined
        const runtime = readRuntimeFile(database, { id: executionID })
        const tasks = graph?.tasks.map((task) => ({ ...task, state: runtime?.tasks[task.id]?.state })) ?? []
        const completed = tasks.filter((task) => task.state?.kind === "completed")
        const cancelled = tasks.filter((task) => task.state?.kind === "cancelled").length
        const unfinished = tasks.filter((task) => task.state?.kind !== "completed" && task.state?.kind !== "cancelled")
        const working = unfinished.filter((task) => task.state && task.state.kind !== "waiting" && task.state.kind !== "blocked")
        const blocked = unfinished.filter((task) => task.state?.kind === "blocked")
        const phaseIDs = new Set(working.length > 0 ? working.map((task) => task.phase) :
          unfinished.length > 0 ? [Math.min(...unfinished.map((task) => task.phase ?? 0))] : [])
        const phases = graph?.phases?.filter((phase) => phaseIDs.has(phase.id) ||
          runtime?.phases[String(phase.id)]?.state.kind.startsWith("architect_")) ?? []
        const stateNames = {
          waiting: "等待调度", worker_issued: "已派发生产，等待领取", worker_claimed: "已领取生产任务，等待执行",
          worker_running: "正在生产", review_ready: "等待审查", reviewer_issued: "已派发审查，等待领取",
          reviewer_claimed: "已领取审查任务，等待执行", reviewer_running: "正在审查",
        }
        const visible = [...working, ...blocked, ...unfinished.filter((task) => !task.state || task.state.kind === "waiting")]
        return {
          root_session_id: execution.root_session_id,
          text: [
            `Static Workflow：${execution.label || "未命名"}`,
            `状态：${!graph && execution.status === "active" ? "planning" : execution.status}`,
            ...(!graph ? [execution.status === "active" ? "任务图尚未发布，仍在规划中；已完成任务数/总数暂不可用。"
              : "任务图尚未发布；已完成任务数/总数暂不可用。"] : [
              `已完成任务：${runtime ? completed.length : "未确认"}/${tasks.length}${cancelled ? `；已取消：${cancelled}` : ""}（任务数量，不代表工作量百分比）`,
              ...(completed.length ? ["已完成项（仅说明任务验收状态，不据此推断某项测试通过）：",
                ...completed.slice(0, 8).map((task) => `- ${task.title}（${task.id}）`),
                ...(completed.length > 8 ? [`另有 ${completed.length - 8} 项已完成任务未逐项列出。`] : [])] : []),
              `当前阶段：${phases.length ? phases.map((phase) => phase.name).join("、") : unfinished.length ? "未声明阶段" : "任务均已终态"}`,
              ...visible.slice(0, 20).map((task) => {
                const state = task.state
                return state?.kind === "blocked"
                  ? `- ${task.title}（${task.id}）：${state.code === "needs_input" ? "等待用户输入" : "阻塞"}${state.code ? ` [${state.code}]` : ""}；原因：${state.reason || "未提供"}`
                  : `- ${task.title}（${task.id}）：${state && state.kind in stateNames ? stateNames[state.kind as keyof typeof stateNames] : "运行状态尚未记录"}`
              }),
              ...(visible.length > 20 ? [`另有 ${visible.length - 20} 个未完成任务未逐项列出。`] : []),
              ...(!runtime ? ["尚无持久化任务运行快照；完成数量尚不能确认。"] : []),
            ]),
            "这是只读进度快照；未触发执行、恢复或重新调度。预计完成时间尚未提供。",
          ].join("\n"),
        }
      } finally {
        database.close()
      }
    },
    catch: (error) => error instanceof Tool.Failure ? error : new Tool.Failure({
      message: `Static Workflow progress is unavailable: ${error instanceof Error ? error.message : String(error)}`,
    }),
  })
})

const durableTask = Effect.fn("StaticTaskObserver.durableTask")(function* (
  database: Database.Interface,
  child: SessionSchema.Info,
  directory: string,
  executionID: string,
): Effect.fn.Return<BackgroundJob.Info, unknown> {
  const saved = yield* Effect.try({
    try: () => {
      const filename = path.join(directory, ".stodex/local/coordinator.sqlite")
      if (!statSync(filename, { throwIfNoEntry: false })) return
      const coordinator = openCoordinatorDatabase(filename, { readonly: true })
      try {
        return {
          job: coordinator
            .statement("SELECT status, output, error FROM coordinator_job WHERE id = ? AND execution_id = ?")
            .get<{ status: string; output: string | null; error: string | null }>(child.id, executionID),
          execution: coordinator
            .statement("SELECT status FROM coordinator_execution WHERE id = ?")
            .get<{ status: string }>(executionID),
        }
      } finally {
        coordinator.close()
      }
    },
    catch: (error) => error,
  })
  const workflow = child.metadata?.staticWorkflow
  const state =
    saved?.job?.status ??
    (workflow && typeof workflow === "object" && "status" in workflow ? workflow.status : undefined)
  const status =
    state === "completed"
      ? "completed"
      : state === "failed" || state === "error" || state === "orphaned"
        ? "error"
        : state === "cancelled" || state === "killed" || state === "superseded"
          ? "cancelled"
          : saved?.execution?.status === "cancelled"
            ? "cancelled"
            : saved?.execution?.status === "failed"
              ? "error"
              : "running"
  const history =
    status === "running" || saved?.job?.output ? [] : yield* LegacySessionHistory.load(database.db, child.id)
  const latest = history.findLast((message) => message.info.role === "assistant")
  return {
    id: child.id,
    type: "task",
    title: child.title,
    started_at: 0,
    status,
    output:
      saved?.job?.output ??
      latest?.parts
        .filter((part) => part.type === "text")
        .map((part) => part.text)
        .join("\n") ??
      "",
    ...(status === "running"
      ? {
          error:
            "No live execution owner in this process; saved Task remains unfinished. TaskOutput does not resume work.",
        }
      : saved?.job?.error
        ? { error: saved.job.error }
        : {}),
  }
})
