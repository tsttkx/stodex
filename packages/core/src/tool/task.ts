export * as TaskTool from "./task"

import { Effect, Layer, Schema } from "effect"
import { ToolFailure } from "@opencode-ai/llm"
import { AgentV2 } from "../agent"
import { makeLocationNode } from "../effect/app-node"
import { PermissionV2 } from "../permission"
import { ToolRegistry } from "./registry"
import { Tool } from "./tool"
import { Tools } from "./tools"

export const name = "Task"
export const Input = Schema.Struct({
  prompt: Schema.String.annotate({ description: "The task for the subagent to complete" }),
  description: Schema.String.annotate({ description: "A short description of the task" }),
  name: Schema.String.pipe(Schema.optional).annotate({ description: "Optional teammate name for team messaging" }),
  subagent_type: Schema.String.pipe(Schema.optional).annotate({ description: "Agent type, such as explore, plan, or general" }),
  run_in_background: Schema.Boolean.pipe(Schema.optional),
})
const Usage = Schema.Struct({
  input_tokens: Schema.Number,
  output_tokens: Schema.Number,
  cache_creation_input_tokens: Schema.NullOr(Schema.Number),
  cache_read_input_tokens: Schema.NullOr(Schema.Number),
  server_tool_use: Schema.NullOr(Schema.Struct({ web_search_requests: Schema.Number, web_fetch_requests: Schema.Number })),
  service_tier: Schema.NullOr(Schema.Literals(["standard", "priority", "batch"])),
  cache_creation: Schema.NullOr(Schema.Struct({ ephemeral_1h_input_tokens: Schema.Number, ephemeral_5m_input_tokens: Schema.Number })),
})
const SyncOutput = Schema.Struct({
  status: Schema.Literal("completed"),
  taskID: Schema.String,
  agentId: Schema.String,
  prompt: Schema.String,
  content: Schema.Array(Schema.Struct({ type: Schema.Literal("text"), text: Schema.String })),
  totalToolUseCount: Schema.Number,
  totalDurationMs: Schema.Number,
  totalTokens: Schema.Number,
  usage: Usage,
  output: Schema.String,
})
const AsyncOutput = Schema.Struct({
  status: Schema.Literal("async_launched"),
  taskID: Schema.String,
  agentId: Schema.String,
  description: Schema.String,
  prompt: Schema.String,
  outputFile: Schema.String,
  canReadOutputFile: Schema.Boolean.pipe(Schema.optional),
})
export const Output = Schema.Union([SyncOutput, AsyncOutput])
export type Output = typeof Output.Type

export const make = Effect.gen(function* () {
  const agents = yield* AgentV2.Service
  const permission = yield* PermissionV2.Service
  const tool = Tool.make({
    description: "Launch a focused subagent to investigate or complete a task.",
    searchHint: "delegate work to a subagent",
    input: Input,
    output: Output,
    toModelOutput: ({ input, output }) => [
      {
        type: "text" as const,
        text:
          output.status === "completed"
            ? output.content.map((part) => part.text).join("\n") || "(Subagent completed but returned no output.)"
            : `Agent "${input.name ?? output.description}" launched successfully.\nagentId: ${output.agentId} (internal ID - do not mention to user. Use SendMessage with to: '${output.agentId}' to continue this agent.)\nThe agent is working in the background. You will be notified automatically when it completes.\nRefer to this agent by its name when replying to the user. Briefly tell the user what you launched and end your response. Do not generate any other text — agent results will arrive in a subsequent message.`,
      },
    ],
    execute: (input, context) =>
      Effect.gen(function* () {
        if (!context.spawnAgent)
          return yield* Effect.fail(new ToolFailure({ message: "Subagent execution is unavailable in this runner" }))
        const childAgent = AgentV2.ID.make(input.subagent_type ?? "general")
        if (!(yield* agents.get(childAgent))) {
          const available = (yield* agents.all()).map((agent) => agent.id).join(", ")
          return yield* Effect.fail(
            new ToolFailure({
              message: `Agent type '${childAgent}' not found. Available agents: ${available}`,
            }),
          )
        }
        yield* permission.assert({
          action: "task",
          resources: [childAgent],
          save: ["*"],
          sessionID: context.sessionID,
          agent: context.agent,
          source: { type: "tool", messageID: context.assistantMessageID, callID: context.toolCallID },
          metadata: { description: input.description, subagent_type: childAgent },
        })
        return yield* context.spawnAgent({
          prompt: input.prompt,
          description: input.description,
          toolCallID: context.toolCallID,
          name: input.name,
          agent: childAgent,
          runInBackground: input.run_in_background,
        })
      }).pipe(
        Effect.mapError((error) =>
          error instanceof ToolFailure ||
          error instanceof PermissionV2.BlockedError ||
          error instanceof PermissionV2.CorrectedError ||
          error instanceof PermissionV2.DeclinedError
            ? error
            : new ToolFailure({ message: String(error) }),
        ),
      ),
  })
  return tool
})

const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const tools = yield* Tools.Service
    const tool = yield* make
    yield* tools.register({ Task: tool, task: tool })
  }).pipe(Effect.orDie),
)

export const node = makeLocationNode({
  name: "tool/task",
  layer,
  deps: [ToolRegistry.node, AgentV2.node, PermissionV2.node],
})
