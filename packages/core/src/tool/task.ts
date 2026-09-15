export * as TaskTool from "./task"

import { Effect, Layer, Schema } from "effect"
import { ToolFailure } from "@opencode-ai/llm"
import { AgentV2 } from "../agent"
import { makeLocationNode } from "../effect/app-node"
import { PermissionV2 } from "../permission"
import { SessionStore } from "../session/store"
import { TeamStore } from "../team-store"
import { ToolRegistry } from "./registry"
import { Tool } from "./tool"
import { Tools } from "./tools"

export const name = "Task"
export const Input = Schema.Struct({
  prompt: Schema.String.annotate({
    description: "The task to complete, with necessary background, scope, deliverable, modification ownership, and validation responsibility. A fork already has the parent conversation, so provide a focused directive.",
  }),
  description: Schema.String.annotate({ description: "A short description of the task" }),
  name: Schema.String.pipe(Schema.optional).annotate({
    description: "Optional short agent name for progress and handoffs",
  }),
  subagent_type: Schema.String.pipe(Schema.optional).annotate({
    description: "Agent type, such as explore, plan, general, or a configured custom agent; defaults to general. In ordinary conversations, use fork to inherit the parent's full conversation history, role, model, and tools instead of starting fresh.",
  }),
  run_in_background: Schema.Boolean.pipe(Schema.optional),
}).annotate({
  parseOptions: { onExcessProperty: "error" },
  messageUnexpectedKey:
    "Unsupported Task parameter. Task creates new agents and does not support task_id or resume. Task cannot resume an old task with no live execution owner.",
})
const Usage = Schema.Struct({
  input_tokens: Schema.Number,
  output_tokens: Schema.Number,
  cache_creation_input_tokens: Schema.NullOr(Schema.Number),
  cache_read_input_tokens: Schema.NullOr(Schema.Number),
  server_tool_use: Schema.NullOr(
    Schema.Struct({ web_search_requests: Schema.Number, web_fetch_requests: Schema.Number }),
  ),
  service_tier: Schema.NullOr(Schema.Literals(["standard", "priority", "batch"])),
  cache_creation: Schema.NullOr(
    Schema.Struct({ ephemeral_1h_input_tokens: Schema.Number, ephemeral_5m_input_tokens: Schema.Number }),
  ),
})
const SyncOutput = Schema.Struct({
  status: Schema.Literal("completed"),
  ordinary: Schema.Boolean.pipe(Schema.optional),
  taskID: Schema.String,
  agentId: Schema.String,
  inputID: Schema.String.pipe(Schema.optional),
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
  ordinary: Schema.Boolean.pipe(Schema.optional),
  taskID: Schema.String,
  agentId: Schema.String,
  inputID: Schema.String.pipe(Schema.optional),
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
  const sessions = yield* SessionStore.Service
  const teams = yield* TeamStore.Service
  const tool = Tool.make({
    description:
      'Create a new agent for an independent task. In ordinary conversations, named agents (or general when subagent_type is omitted) start with fresh context and their own configuration: provide the necessary background, scope, deliverable, modification ownership, and validation responsibility. Use subagent_type: "fork" only when the task needs the parent\'s full conversation history; the fork inherits the parent\'s role, model, system instructions, and available tools within the existing permission boundary. Give a fork a focused task directive. Keep latency-sensitive work and tightly shared execution steps in the main agent. Fork selection is not available for Team or Workflow tasks, which retain their existing behavior. Task does not accept task_id or resume parameters. The agent\'s final answer is delivered automatically; SendMessage is for follow-up instructions.',
    searchHint: "delegate work to a subagent",
    input: Input,
    output: Output,
    toModelOutput: ({ input, output }) => [
      {
        type: "text" as const,
        text:
          output.status === "completed"
            ? output.content.map((part) => part.text).join("\n") || "(Subagent completed but returned no output.)"
            : output.ordinary
              ? `Agent "${input.name ?? output.description}" is working in the background.\nagentId: ${output.agentId} (use SendMessage with to: '${output.agentId}' for follow-up instructions)\ntaskID: ${output.taskID} (use TaskOutput or TaskStop for this task)\nThe final answer will be delivered automatically. Continue independent work while the agent runs. When only necessary results remain, use TaskOutput with block=true. Refer to the agent by its name when replying to the user.`
              : `Agent "${input.name ?? output.description}" launched successfully.\nagentId: ${output.agentId} (internal ID - do not mention to user. Use SendMessage with to: '${output.agentId}' to continue this agent.)\nThe agent is working in the background. You will be notified automatically when it completes.\nRefer to this agent by its name when replying to the user. Briefly tell the user what you launched and end your response. Do not generate any other text — agent results will arrive in a subsequent message.`,
      },
    ],
    execute: (input, context) =>
      Effect.gen(function* () {
        if (!context.spawnAgent)
          return yield* Effect.fail(new ToolFailure({ message: "Subagent execution is unavailable in this runner" }))
        const parent = yield* sessions.get(context.sessionID)
        const ordinary =
          parent?.metadata?.staticWorkflow === undefined &&
          parent?.metadata?.dynamicWorkflow === undefined &&
          !(yield* teams.findBySession(context.sessionID))
        const fork = input.subagent_type === "fork"
        if (fork && !ordinary)
          return yield* Effect.fail(new ToolFailure({ message: "Fork context is available only for ordinary Task agents, not Team or Workflow tasks" }))
        const childAgent = fork ? context.agent : AgentV2.ID.make(input.subagent_type ?? "general")
        if (!(yield* agents.get(childAgent))) {
          const available = (yield* agents.all()).map((agent) => agent.id).join(", ")
          return yield* Effect.fail(
            new ToolFailure({
              message: `Agent type '${childAgent}' not found. Available agents: ${available}`,
            }),
          )
        }
        if (ordinary && !permission.taskAuthorization)
          return yield* Effect.fail(new ToolFailure({ message: "Ordinary agent task authorization is unavailable" }))
        const authorization = ordinary
          ? yield* permission.taskAuthorization!({
              sessionID: context.sessionID,
              parentAgent: context.agent,
              childAgent,
            })
          : undefined
        yield* permission.assert({
          action: "task",
          resources: fork ? [...new Set(["fork", childAgent])] : [childAgent],
          save: ["*"],
          sessionID: context.sessionID,
          agent: context.agent,
          source: { type: "tool", messageID: context.assistantMessageID, callID: context.toolCallID },
          metadata: { description: input.description, subagent_type: fork ? "fork" : childAgent },
        })
        return yield* context.spawnAgent({
          prompt: input.prompt,
          description: input.description,
          toolCallID: context.toolCallID,
          assistantMessageID: context.assistantMessageID,
          sourceAgent: context.agent,
          authorization,
          name: input.name,
          agent: childAgent,
          contextMode: ordinary ? fork ? "fork" : "fresh" : undefined,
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
  deps: [ToolRegistry.node, AgentV2.node, PermissionV2.node, SessionStore.node, TeamStore.node],
})
