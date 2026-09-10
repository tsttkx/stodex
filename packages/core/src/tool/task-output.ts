export * as TaskOutputTool from "./task-output"

import { Effect, Layer, Schema } from "effect"
import { ToolFailure } from "@opencode-ai/llm"
import { BackgroundJob } from "../background-job"
import { makeLocationNode } from "../effect/app-node"
import { ToolRegistry } from "./registry"
import { Tool } from "./tool"
import { Tools } from "./tools"
import { ToolOutputStore } from "../tool-output-store"

export const name = "TaskOutput"
export const Input = Schema.Struct({
  task_id: Schema.String,
  block: Schema.Boolean.pipe(Schema.optional),
  timeout: Schema.Number.check(Schema.isInt(), Schema.isGreaterThanOrEqualTo(0), Schema.isLessThanOrEqualTo(600_000)).pipe(Schema.optional),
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
})

const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const tools = yield* Tools.Service
    const jobs = yield* BackgroundJob.Service
    const outputStore = yield* ToolOutputStore.Service
    yield* tools.register({
      [name]: Tool.make({
        description: "Retrieve the result of a background Task. Use block=true to wait for completion.",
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
            const current = yield* jobs.get(input.task_id)
            if (!current) return yield* Effect.fail(new ToolFailure({ message: `Unknown task: ${input.task_id}` }))
            const owner = current.metadata?.sessionID ?? current.metadata?.parentSessionId
            if (typeof owner !== "string" || owner !== context.sessionID)
              return yield* Effect.fail(new ToolFailure({ message: `Unknown task: ${input.task_id}` }))
            const block = input.block ?? true
            const waited = block && current.status === "running"
              ? yield* Effect.gen(function* () {
                  if (context.onProgress)
                    yield* context.onProgress({
                      structured: {
                        type: "waiting_for_task",
                        taskDescription: current.title ?? input.task_id,
                        taskType: current.type === "bash" || current.type === "monitor" ? "local_bash" : current.type === "mcp" ? "mcp" : "local_agent",
                      },
                      content: [],
                    })
                  return yield* jobs.wait({ id: input.task_id, timeout: input.timeout ?? 30_000 })
                })
              : undefined
            const result = waited?.info ?? (yield* jobs.get(input.task_id))
            if (!result) return yield* Effect.fail(new ToolFailure({ message: `Unknown task: ${input.task_id}` }))
            const resultOwner = result.metadata?.sessionID ?? result.metadata?.parentSessionId
            if (typeof resultOwner !== "string" || resultOwner !== context.sessionID)
              return yield* Effect.fail(new ToolFailure({ message: `Unknown task: ${input.task_id}` }))
            const running = result.status === "running"
            const retrieval_status = waited?.timedOut === true
              ? ("timeout" as const)
              : running
                ? ("not_ready" as const)
                : ("success" as const)
            if (retrieval_status === "success") yield* jobs.updateMetadata(result.id, { retrieved: true })
            const output = result.output ?? (typeof result.metadata?.outputFile === "string" && outputStore.read
              ? yield* outputStore.read(result.metadata.outputFile)
              : "")
            return {
              retrieval_status,
              task: {
                task_id: result.id,
                task_type: result.type === "bash" || result.type === "monitor" ? "local_bash" : result.type === "mcp" ? "mcp" : "local_agent",
                status:
                  result.status === "error"
                    ? "failed"
                    : result.status === "cancelled"
                      ? "killed"
                      : result.status,
                description: result.title ?? result.id,
                output,
                ...(result.type === "bash" || result.type === "monitor" ? { exitCode: result.exitCode ?? null } : {}),
                ...(result.error ? { error: result.error } : {}),
                ...(typeof result.metadata?.prompt === "string" ? { prompt: result.metadata.prompt } : {}),
                ...(result.type === "task" ? { result: output } : {}),
              },
            }
          }).pipe(Effect.mapError((error) => error instanceof ToolFailure ? error : new ToolFailure({ message: String(error) }))),
      }),
    }).pipe(Effect.orDie)
  }),
)

export const node = makeLocationNode({ name: "tool/task-output", layer, deps: [ToolRegistry.node, BackgroundJob.node, ToolOutputStore.node] })
