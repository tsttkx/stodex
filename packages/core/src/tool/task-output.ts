export * as TaskOutputTool from "./task-output"

import { Effect, Layer, Schema } from "effect"
import { ToolFailure } from "@stodex-ai/llm"
import { BackgroundJob } from "../background-job"
import { Database } from "../database/database"
import { makeLocationNode } from "../effect/app-node"
import { SessionAgentTask } from "../session/agent-task"
import { SessionBackgroundTask } from "../session/background-task"
import { SessionSchema } from "../session/schema"
import { ToolRegistry } from "./registry"
import { Tool } from "./tool"
import { Tools } from "./tools"
import { ToolOutputStore } from "../tool-output-store"

export const name = "TaskOutput"
export const Input = Schema.Struct({
  task_id: Schema.String,
  block: Schema.Boolean.pipe(Schema.optional),
  timeout: Schema.Number.check(
    Schema.isInt(),
    Schema.isGreaterThanOrEqualTo(0),
    Schema.isLessThanOrEqualTo(600_000),
  ).pipe(Schema.optional),
})
const Task = Schema.Struct({
  task_id: Schema.String,
  task_type: Schema.String,
  status: Schema.String,
  description: Schema.String,
  output: Schema.String,
  exitCode: Schema.NullOr(Schema.Number).pipe(Schema.optional),
  error: Schema.String.pipe(Schema.optional),
  prompt: Schema.String.pipe(Schema.optional),
  result: Schema.String.pipe(Schema.optional),
})
export const Output = Schema.Struct({
  retrieval_status: Schema.Literals(["success", "timeout", "not_ready"]),
  task: Schema.NullOr(Task),
  metadata: Schema.Struct({ sessionResponseBoundary: Schema.Boolean }).pipe(Schema.optional),
})

export const make = Effect.gen(function* () {
  const jobs = yield* BackgroundJob.Service
  const database = yield* Database.Service
  const outputStore = yield* ToolOutputStore.Service
  return Tool.make({
    description:
      "Retrieve the result of a background Task using its task ID or ordinary agent ID. Background shell completion is notified automatically. Use this tool when you need the output; do not repeat empty polls while waiting. Use block=true for a bounded wait. Static Workflow coordinators always return immediately and notify the main session when input or results are available.",
    searchHint: "read subagent task output",
    input: Input,
    output: Output,
    toModelOutput: ({ output }) => {
      const lines = [`<retrieval_status>${output.retrieval_status}</retrieval_status>`]
      if (!output.task) return [{ type: "text", text: lines.join("\n\n") }]
      lines.push(`<task_id>${output.task.task_id}</task_id>`)
      lines.push(`<task_type>${output.task.task_type}</task_type>`)
      lines.push(`<status>${output.task.status}</status>`)
      if (output.task.exitCode !== undefined && output.task.exitCode !== null)
        lines.push(`<exit_code>${output.task.exitCode}</exit_code>`)
      if (output.task.output.trim()) lines.push(`<output>\n${output.task.output.trimEnd()}\n</output>`)
      if (output.task.error) lines.push(`<error>${output.task.error}</error>`)
      return [{ type: "text", text: lines.join("\n\n") }]
    },
    execute: (input, context) =>
      Effect.gen(function* () {
        const direct = yield* jobs.get(input.task_id)
        const saved = direct
          ? undefined
          : ((yield* SessionAgentTask.get(database.db, input.task_id)) ??
            (Schema.is(SessionSchema.ID)(input.task_id)
              ? yield* SessionAgentTask.latest(database.db, input.task_id)
              : undefined))
        const taskID = saved?.source.parentSessionID === context.sessionID ? saved.taskID : input.task_id
        const current = direct ?? (taskID === input.task_id ? undefined : yield* jobs.get(taskID))
        if (!current) {
          const shell = saved
            ? undefined
            : yield* SessionBackgroundTask.get(database.db, context.sessionID, input.task_id)
          if (shell) {
            const output = shell.outputFile && outputStore.read ? yield* outputStore.read(shell.outputFile) : ""
            return {
              retrieval_status: shell.outcome ? ("success" as const) : ("not_ready" as const),
              task: {
                task_id: shell.taskID,
                task_type: "local_bash",
                status: !shell.outcome
                  ? "unavailable"
                  : shell.outcome.status === "error"
                    ? "failed"
                    : shell.outcome.status === "cancelled"
                      ? "killed"
                      : "completed",
                description: shell.description,
                output: output || shell.outcome?.output || "",
                exitCode: shell.outcome?.exitCode ?? null,
                ...(!shell.outcome
                  ? {
                      error:
                        "No live execution owner in this process. Showing saved output only; completion and exit status are unknown. TaskOutput does not resume or rerun the command.",
                    }
                  : shell.outcome.error
                    ? { error: shell.outcome.error }
                    : {}),
              },
            }
          }
          if (!saved || saved.source.parentSessionID !== context.sessionID)
            return yield* Effect.fail(new ToolFailure({ message: `Unknown task: ${input.task_id}` }))
          const ready = saved.outcome !== undefined
          const error = ready
            ? [
                saved.outcome?.status === "failed" ? saved.outcome.reason : undefined,
                saved.deliveryError ? `Result notification could not be delivered: ${saved.deliveryError}` : undefined,
              ]
                .filter(Boolean)
                .join("\n") || undefined
            : (saved.deliveryError ??
              `No live execution owner in this process; saved Task state is ${saved.state}. TaskOutput does not resume work.`)
          if (!ready && (input.block ?? true))
            return yield* Effect.fail(new ToolFailure({ message: `Task ${saved.taskID} remains unsettled: ${error}` }))
          const receipt = (yield* SessionAgentTask.inputs(database.db, saved.taskID)).find(
            (receipt) => receipt.inputID === saved.inputID,
          )
          return {
            retrieval_status: ready ? ("success" as const) : ("not_ready" as const),
            task: {
              task_id: saved.taskID,
              task_type: "local_agent",
              status: !ready
                ? saved.state === "closing"
                  ? "settling"
                  : saved.state
                : saved.outcome!.status === "cancelled"
                  ? "killed"
                  : saved.outcome!.status,
              description: saved.description,
              output: saved.outcome?.text ?? "",
              ...(error ? { error } : {}),
              ...(receipt ? { prompt: receipt.prompt.text } : {}),
              ...(ready ? { result: saved.outcome?.text ?? "" } : {}),
            },
          }
        }
        const owner = current.metadata?.sessionID ?? current.metadata?.parentSessionId
        if (typeof owner !== "string" || owner !== context.sessionID)
          return yield* Effect.fail(new ToolFailure({ message: `Unknown task: ${input.task_id}` }))
        // The coordinator owns its planning children and sends notifications.
        // Blocking its parent would occupy the main conversation for minutes.
        const backgroundCoordinator = current.metadata?.coordinator_manages_planning === true
        const block = !backgroundCoordinator && (input.block ?? true)
        const retried =
          block && current.status === "running" && current.settlement?.state === "failed"
            ? yield* jobs.retrySettlement(current.id)
            : undefined
        const observed = retried ?? current
        const waited =
          block && observed.status === "running"
            ? yield* Effect.gen(function* () {
                if (context.onProgress)
                  yield* context.onProgress({
                    structured: {
                      type: "waiting_for_task",
                      taskDescription: current.title ?? current.id,
                      taskType:
                        current.type === "bash" || current.type === "monitor"
                          ? "local_bash"
                          : current.type === "mcp"
                            ? "mcp"
                            : "local_agent",
                    },
                    content: [],
                  })
                return yield* jobs.wait({ id: current.id, timeout: input.timeout ?? 30_000 })
              })
            : undefined
        const result = waited?.info ?? (yield* jobs.get(current.id))
        if (!result) return yield* Effect.fail(new ToolFailure({ message: `Unknown task: ${input.task_id}` }))
        const resultOwner = result.metadata?.sessionID ?? result.metadata?.parentSessionId
        if (typeof resultOwner !== "string" || resultOwner !== context.sessionID)
          return yield* Effect.fail(new ToolFailure({ message: `Unknown task: ${input.task_id}` }))
        const settlementError =
          waited?.settlementError ??
          (result.settlement?.state === "failed"
            ? (result.settlement.error ?? "Task settlement could not be saved")
            : undefined)
        if (block && result.status === "running" && settlementError !== undefined)
          return yield* Effect.fail(
            new ToolFailure({ message: `Task ${input.task_id} remains unsettled: ${settlementError}` }),
          )
        const running = result.status === "running"
        const retrieval_status =
          waited?.timedOut === true ? ("timeout" as const) : running ? ("not_ready" as const) : ("success" as const)
        if (retrieval_status === "success") yield* jobs.updateMetadata(result.id, { retrieved: true })
        const output =
          result.output ??
          (typeof result.metadata?.outputFile === "string" && outputStore.read
            ? yield* outputStore.read(result.metadata.outputFile)
            : "")
        return {
          retrieval_status,
          ...(backgroundCoordinator && running ? { metadata: { sessionResponseBoundary: true } } : {}),
          task: {
            task_id: result.id,
            task_type:
              result.type === "bash" || result.type === "monitor"
                ? "local_bash"
                : result.type === "mcp"
                  ? "mcp"
                  : "local_agent",
            status:
              running && settlementError !== undefined
                ? "settlement_failed"
                : running && result.settlement !== undefined
                  ? "settling"
                  : result.status === "error"
                    ? "failed"
                    : result.status === "cancelled"
                      ? "killed"
                      : result.status,
            description: result.title ?? result.id,
            output,
            ...(result.type === "bash" || result.type === "monitor" ? { exitCode: result.exitCode ?? null } : {}),
            ...(settlementError !== undefined
              ? { error: running ? settlementError : `Result notification could not be delivered: ${settlementError}` }
              : result.error
                ? { error: result.error }
                : {}),
            ...(typeof result.metadata?.prompt === "string" ? { prompt: result.metadata.prompt } : {}),
            ...(result.type === "task" && !running ? { result: output } : {}),
          },
        }
      }).pipe(
        Effect.mapError((error) =>
          error instanceof ToolFailure ? error : new ToolFailure({ message: String(error) }),
        ),
      ),
  })
})

const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const tools = yield* Tools.Service
    yield* tools.register({ [name]: yield* make }).pipe(Effect.orDie)
  }),
)

export const node = makeLocationNode({
  name: "tool/task-output",
  layer,
  deps: [ToolRegistry.node, BackgroundJob.node, ToolOutputStore.node, Database.node],
})
