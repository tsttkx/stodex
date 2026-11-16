export * as TaskTool from "./task"

import { Effect, Layer, Option, Schema } from "effect"
import { ToolFailure } from "@stodex-ai/llm"
import { AgentV2 } from "../agent"
import { makeLocationNode } from "../effect/app-node"
import { PermissionV2 } from "../permission"
import { SessionStore } from "../session/store"
import { TeamStore } from "../team-store"
import { ToolRegistry } from "./registry"
import { Tool } from "./tool"
import { SubagentPolicy } from "../session/subagent-policy"
import { Tools } from "./tools"
import { Catalog } from "../catalog"
import { AgentDefinition } from "../session/agent-definition"

export const name = "Task"
export const Input = Schema.Struct({
  prompt: Schema.String.annotate({
    description: "The task for the agent to perform",
  }),
  description: Schema.String.annotate({ description: "A short (3-5 word) description of the task" }),
  name: Schema.String.pipe(Schema.optional).annotate({
    description: "Name for the spawned agent. Makes it addressable via SendMessage({to: name}) while running.",
  }),
  team_name: Schema.String.pipe(Schema.optional).annotate({
    description: "Accepted for compatibility and ignored; teammates belong to the current session's automatic team.",
  }),
  subagent_type: Schema.String.pipe(Schema.optional).annotate({
    description:
      "Agent type, such as explore, plan, general, or a configured custom agent; defaults to general. In ordinary conversations, use fork to inherit the parent's full conversation history, role, model, and tools instead of starting fresh.",
  }),
  run_in_background: Schema.Boolean.pipe(Schema.optional).annotate({
    description:
      "Set to true to run this agent in the background. Use the exact field name run_in_background; background is not a supported alias. You will be notified when it completes.",
  }),
  model: Schema.String.pipe(Schema.optional).annotate({
    description:
      "Model for this agent: an available model ID or alias such as sonnet, opus, or haiku. Forks inherit the parent model.",
  }),
  isolation: Schema.Literal("worktree").pipe(Schema.optional).annotate({
    description:
      "Run this ordinary agent in an isolated Git worktree. An explicit isolation request does not launch a teammate.",
  }),
}).annotate({
  parseOptions: { onExcessProperty: "error" },
  messageUnexpectedKey:
    "Unsupported Task parameter. To create a background agent, use run_in_background (not background). Task creates new agents only and does not accept task_id or resume. To continue an existing agent, use SendMessage with the agent's ID or name as the to field.",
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
  teammate: Schema.Boolean.pipe(Schema.optional),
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
  worktree: Schema.Struct({
    directory: Schema.String,
    retained: Schema.Boolean,
    backgroundTaskIDs: Schema.Array(Schema.String).pipe(Schema.optional),
  }).pipe(Schema.optional),
})
const AsyncOutput = Schema.Struct({
  status: Schema.Literal("async_launched"),
  metadata: Schema.Struct({ sessionTurnBoundary: Schema.Boolean }).pipe(Schema.optional),
  ordinary: Schema.Boolean.pipe(Schema.optional),
  teammate: Schema.Boolean.pipe(Schema.optional),
  taskID: Schema.String,
  agentId: Schema.String,
  inputID: Schema.String.pipe(Schema.optional),
  description: Schema.String,
  prompt: Schema.String,
  outputFile: Schema.String,
  canReadOutputFile: Schema.Boolean.pipe(Schema.optional),
  worktree: Schema.Struct({
    directory: Schema.String,
    retained: Schema.Boolean,
    backgroundTaskIDs: Schema.Array(Schema.String).pipe(Schema.optional),
  }).pipe(Schema.optional),
})
export const Output = Schema.Union([SyncOutput, AsyncOutput])
export type Output = typeof Output.Type

export const make = Effect.gen(function* () {
  const agents = yield* AgentV2.Service
  const permission = yield* PermissionV2.Service
  const sessions = yield* SessionStore.Service
  const teams = yield* TeamStore.Service
  const catalog = Option.getOrUndefined(yield* Effect.serviceOption(Catalog.Service))
  const tool = Tool.make({
    description: `Launch a new agent to handle complex, multi-step tasks autonomously.

In ordinary conversations, agents (or general when subagent_type is omitted) start with fresh context and their own configuration. Each non-fork Task invocation starts without context — provide a complete task description. With experimental Agent Teams enabled in an interactive main session, providing a name starts a teammate unless the call requests fork or isolation. Unnamed calls remain ordinary subagents. Use subagent_type: "fork" when the task needs the parent's full conversation history; the fork inherits the parent's role, model, system instructions, and available tools within the existing permission boundary. Give a fork a focused task directive. A Team Lead can also launch ordinary subagents and forks. Teammates can only launch foreground subagents; their children and Workflow tasks cannot request fork context.

Usage notes:
- Always include a short description (3-5 words) summarizing what the agent will do.
- When the agent is done, it will return a single message back to you. The result returned by the agent is not visible to the user. To show the user the result, you should send a text message back to the user with a concise summary of the result.
- Give the agent a complete, direct assignment and tell it to execute immediately. A spawned agent cannot ask the user for confirmation; it must not spend its final response proposing a plan or asking whether it should begin.
- You can optionally run agents in the background using the run_in_background parameter. When an agent runs in the background, you will be automatically notified when it completes — do NOT sleep, poll, or proactively check on its progress. Continue with other work or respond to the user instead.
- Foreground vs background: Run agents in the background by default. Use foreground when you need the agent's results before you can proceed — e.g., research agents whose findings inform your next steps. Use background when you have independent work to do in parallel.
- To continue a previously spawned agent, use SendMessage with the agent's ID or name as the to field. The agent resumes with its full context preserved. Task does not accept task_id or resume parameters.
- Task accepts run_in_background, never background. TaskStop accepts task_id; Task does not.
- Clearly tell the agent whether you expect it to write code or just to do research (search, file reads, web fetches, etc.).`,
    searchHint: "delegate work to a subagent",
    input: Input,
    output: Output,
    toModelOutput: ({ input, output }) => {
      if (output.status === "completed")
        return [
          {
            type: "text" as const,
            text:
              (output.content.map((part) => part.text).join("\n") || "(Subagent completed but returned no output.)") +
              (output.ordinary
                ? `\nagentId: ${output.agentId} (use SendMessage with to: '${output.agentId}' to continue this agent)\n<usage>total_tokens: ${output.totalTokens}\ntool_uses: ${output.totalToolUseCount}\nduration_ms: ${output.totalDurationMs}</usage>`
                : ""),
          },
        ]
      return [
        {
          type: "text" as const,
          text:
            (output.ordinary || output.teammate
              ? `Async agent launched successfully.\nagentId: ${output.agentId} (internal ID - do not mention to user. Use SendMessage with to: '${output.agentId}' to continue this agent, or TaskStop with task_id: '${output.agentId}' to stop it.)\nThe agent is working in the background. You will be notified automatically when it completes.\nDo not duplicate this agent's work — avoid working with the same files or topics it is using. Continue with other work or respond to the user instead.`
              : `Agent "${input.name ?? output.description}" launched successfully.\nagentId: ${output.agentId} (internal ID - do not mention to user. Use SendMessage with to: '${output.agentId}' to continue this agent, or TaskStop with task_id: '${output.agentId}' to stop it.)\nThe agent is working in the background. You will be notified automatically when it completes.\nRefer to this agent by its name when replying to the user. Briefly tell the user what you launched and end your response. Do not generate any other text — agent results will arrive in a subsequent message.`) +
            (output.canReadOutputFile && output.outputFile ? `\nUse Read on the result file: ${output.outputFile}` : ""),
        },
      ]
    },
    execute: (input, context) =>
      Effect.gen(function* () {
        if (!context.spawnAgent)
          return yield* Effect.fail(new ToolFailure({ message: "Subagent execution is unavailable in this runner" }))
        const parent = yield* sessions.get(context.sessionID)
        const workflow = !(
          parent?.metadata?.staticWorkflow === undefined && parent?.metadata?.dynamicWorkflow === undefined
        )
        const team = yield* teams.findBySession(context.sessionID)
        const member = !workflow && team !== undefined && team.leadSessionID !== context.sessionID
        const fork = input.subagent_type === "fork"
        const policy = context.subagentPolicy ?? SubagentPolicy.resolve(false)
        const teammate = SubagentPolicy.teammate(policy, {
          lead: !parent?.parentID && !member,
          workflow,
          name: input.name,
          contextMode: fork ? "fork" : "fresh",
          isolation: input.isolation,
        })
        const ordinary = !workflow && !member && !teammate
        if (input.model !== undefined && (workflow || AgentV2.subagentModelForced()))
          return yield* new ToolFailure({
            message: workflow
              ? "Task model overrides are unavailable for Workflow tasks."
              : "Task model overrides are unavailable while SUBAGENT_MODEL_FORCE is enabled.",
          })
        if (fork && (workflow || member))
          return yield* Effect.fail(
            new ToolFailure({ message: "Fork context is unavailable for teammate children and Workflow tasks" }),
          )
        if (fork && (yield* sessions.forkTranscript(context.sessionID))?.contextMode === "fork")
          return yield* new ToolFailure({ message: "A fork cannot spawn another fork" })
        if (ordinary && fork && !policy.forkMode)
          return yield* new ToolFailure({ message: "Fork mode is disabled. Use a named subagent type instead." })
        if (ordinary && (policy.forkMode || policy.backgroundDisabled) && input.run_in_background !== undefined)
          return yield* new ToolFailure({
            message:
              "run_in_background is unavailable while fork mode is enabled or background tasks are disabled. Omit it; the session determines foreground or background execution.",
          })
        const childAgent = fork ? context.agent : AgentV2.ID.make(input.subagent_type ?? "general")
        const sourceAgents = context.agentSource ?? agents
        const sourcePermission = context.permissionSource ?? permission
        if (
          !workflow &&
          !parent?.parentID &&
          !AgentDefinition.allowsChild(yield* sourceAgents.get(context.agent), fork ? "fork" : childAgent)
        )
          return yield* new ToolFailure({
            message: `Agent type '${fork ? "fork" : childAgent}' is unavailable under this agent's tools definition.`,
          })
        const definition = yield* sourceAgents.get(childAgent)
        if (!definition) {
          const available = (yield* sourceAgents.all()).map((agent) => agent.id).join(", ")
          return yield* Effect.fail(
            new ToolFailure({
              message: `Agent type '${childAgent}' not found. Available agents: ${available}`,
            }),
          )
        }
        if (
          member &&
          (definition.background === true ||
            (!policy.forkMode && !policy.backgroundDisabled && input.run_in_background === true))
        )
          return yield* new ToolFailure({ message: "Teammate subagents cannot run in the background" })
        const tracked = ordinary || (member && (input.isolation ?? definition.isolation) === "worktree")
        if (tracked && !sourcePermission.taskAuthorization)
          return yield* Effect.fail(new ToolFailure({ message: "Ordinary agent task authorization is unavailable" }))
        const authorization = tracked
          ? yield* sourcePermission.taskAuthorization!({
              sessionID: context.sessionID,
              parentAgent: context.agent,
              childAgent,
              contextMode: fork ? "fork" : "fresh",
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
          ...(input.model === undefined
            ? {}
            : {
                model: AgentV2.subagentModel({
                  parent: context.model ?? parent?.model,
                  explicit: input.model,
                  fork,
                  available: catalog ? yield* catalog.model.available() : undefined,
                }),
              }),
          teammate,
          isolation: teammate || workflow ? undefined : (input.isolation ?? definition.isolation),
          contextMode: ordinary ? (fork ? "fork" : "fresh") : undefined,
          runInBackground: teammate
            ? true
            : member
              ? false
              : ordinary
                ? SubagentPolicy.background(policy, input.run_in_background, definition.background)
                : input.run_in_background,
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
  deps: [ToolRegistry.node, AgentV2.node, PermissionV2.node, SessionStore.node, TeamStore.node, Catalog.node],
})
