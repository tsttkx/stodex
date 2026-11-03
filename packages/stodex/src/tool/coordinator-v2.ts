import { Cause, Effect, Fiber, JsonSchema, Layer, Schema, Scope } from "effect"
import { AgentV2 } from "@stodex-ai/core/agent"
import { TaskTool } from "@stodex-ai/core/tool/task"
import { TaskOutputTool } from "@stodex-ai/core/tool/task-output"
import { TaskStopTool } from "@stodex-ai/core/tool/task-stop"
import { SendMessageTool } from "@stodex-ai/core/tool/send-message"
import { ListAgentsTool } from "@stodex-ai/core/tool/list-agents"
import { BackgroundJob } from "@stodex-ai/core/background-job"
import { Database } from "@stodex-ai/core/database/database"
import { ToolOutputStore } from "@stodex-ai/core/tool-output-store"
import { SessionStore } from "@stodex-ai/core/session/store"
import { CrossSession } from "@stodex-ai/core/session/cross-session"
import { TeamStore } from "@stodex-ai/core/team-store"
import { PermissionV2 } from "@stodex-ai/core/permission"
import { Location } from "@stodex-ai/core/location"
import { Tool as CoreTool } from "@stodex-ai/core/tool/tool"
import { Tools } from "@stodex-ai/core/tool/tools"
import { ToolRegistry } from "@stodex-ai/core/tool/registry"
import { Agent } from "@/agent/agent"
import { InstanceRef, WorkspaceRef } from "@/effect/instance-ref"
import { MessageID, SessionID } from "@/session/schema"
import { Project } from "@/project/project"
import type { InstanceContext } from "@/project/instance-context"
import { makeLocationNode } from "@stodex-ai/core/effect/app-node"
import * as LegacyTool from "./tool"
import { CoordinatorDefinition } from "./coordinator-definition"
import { Truncate } from "./truncate"
import { Parameters } from "./task-schema"
import type { TaskPromptOps } from "./task"
import { StaticTaskObserver } from "./static-task-observer"
import { StaticWorkflowMessages } from "./static-workflow-messages"
import { Session } from "@/session/session"

export type StaticWorkflow = {
  readonly task: () => Effect.Effect<LegacyTool.Def<typeof Parameters>>
  readonly prompts: TaskPromptOps
}

const LegacyOutput = Schema.Struct({
  title: Schema.String,
  metadata: Schema.Unknown,
  output: Schema.String,
  attachments: Schema.optional(Schema.Array(Schema.Unknown)),
})

type AdapterInput = {
  readonly project?: Project.Interface
  readonly background: BackgroundJob.Interface
  readonly staticWorkflow: StaticWorkflow
}

const inputSchema = (definition: Pick<LegacyTool.Def, "parameters" | "jsonSchema">): JsonSchema.JsonSchema => {
  if (definition.jsonSchema) return { ...definition.jsonSchema }
  const document = Schema.toJsonSchemaDocument(definition.parameters)
  return Object.keys(document.definitions).length === 0
    ? document.schema
    : { ...document.schema, $defs: document.definitions }
}

const layer = (input: AdapterInput) =>
  Layer.effectDiscard(
    Effect.gen(function* () {
      const tools = yield* Tools.Service
      const permission = yield* PermissionV2.Service
      const sessions = yield* SessionStore.Service
      const location = yield* Location.Service
      const projectService = input.project ?? (yield* Project.Service)

      const agents = yield* Agent.Service
      const truncate = yield* Truncate.Service
      const scope = yield* Scope.Scope
      // Tool discovery needs the exact schema and description, not the Static
      // Workflow dispatcher. Keep its real wrappers owned by this Location and
      // initialize them only when a coordinator tool is actually executed.
      const definitions = yield* Effect.cached(
        Effect.gen(function* () {
          const { CoordinatorExecutionTool, CoordinatorGraphTool, CoordinatorStatusTool } = yield* Effect.promise(
            () => import("./coordinator"),
          )
          const { CoordinatorControlTool } = yield* Effect.promise(() => import("./coordinator-control"))
          return {
            Execution: yield* LegacyTool.init(yield* CoordinatorExecutionTool),
            Graph: yield* LegacyTool.init(yield* CoordinatorGraphTool),
            Status: yield* LegacyTool.init(yield* CoordinatorStatusTool),
            Control: yield* LegacyTool.init(yield* CoordinatorControlTool),
          }
        }).pipe(
          Effect.provideService(Agent.Service, agents),
          Effect.provideService(Truncate.Service, truncate),
          Effect.provideService(BackgroundJob.Service, input.background),
          Effect.forkIn(scope),
        ),
      )
      const coordinator = (name: "Execution" | "Graph" | "Status" | "Control") =>
        makeCoordinatorTool(
          CoordinatorDefinition[name],
          definitions.pipe(Effect.flatMap(Fiber.join), Effect.map((tools) => tools[name])),
          location,
          projectService,
          permission,
        )
      const ordinaryTask = yield* TaskTool.make
      const task = makeStaticTask(input.staticWorkflow, ordinaryTask, location, projectService, permission, sessions)
      const observers = yield* StaticTaskObserver.make({
        background: input.background,
        location,
        project: projectService,
      })
      const messaging = yield* StaticWorkflowMessages.make({
        background: input.background,
        location,
        task: makeStaticTask(input.staticWorkflow, ordinaryTask, location, projectService, permission, sessions, true),
      })

      yield* tools
        .register({
          Task: task,
          task,
          ...observers,
          ...messaging,
          coordinator_execution: coordinator("Execution"),
          coordinator_graph: coordinator("Graph"),
          coordinator_status: coordinator("Status"),
          coordinator_control: coordinator("Control"),
        })
        .pipe(Effect.orDie)
    }),
  )

export function makeStaticTask(
  workflow: StaticWorkflow,
  ordinaryTask: CoreTool.AnyTool,
  location: Location.Info,
  projectService: Project.Interface,
  permission: PermissionV2.Interface,
  sessions: SessionStore.Interface,
  steering = false,
) {
  const advertised = Schema.Struct({
    ...TaskTool.Input.fields,
    execution_id: Parameters.fields.execution_id,
    task_id: Parameters.fields.task_id.annotate({
      description:
        "Static Workflow roles only: resume a session bound to the existing execution. For ordinary agents, use SendMessage instead.",
    }),
    command: Parameters.fields.command.annotate({
      description: "Static Workflow roles only: the command that triggered this task.",
    }),
  })
  return CoreTool.make({
    description: `${CoreTool.definition("Task", ordinaryTask)
      .description.replace(
        "Task does not accept task_id or resume parameters.",
        "Ordinary Task calls do not accept task_id or resume parameters.",
      )
      .replace(
        "TaskStop accepts task_id; Task does not.",
        "TaskStop accepts task_id; ordinary Task does not.",
      )} For Static Workflow roles only, pass execution_id from coordinator_execution to start a coordinator; use task_id to resume its bound session.`,
    // Advertise the canonical ordinary-agent contract. Keep decoding legacy
    // Static Workflow inputs without exposing their background alias to models.
    inputJsonSchema: Schema.toJsonSchemaDocument(advertised).schema,
    input: Schema.Struct({ ...Parameters.fields, ...TaskTool.Input.fields }),
    output: Schema.Struct({
      structured: Schema.Unknown,
      content: Schema.Array(Schema.Struct({ type: Schema.Literal("text"), text: Schema.String })),
    }),
    structured: Schema.Unknown,
    toStructuredOutput: ({ output }) => output.structured,
    toModelOutput: ({ output }) => output.content,
    execute: (input, context) =>
      Effect.gen(function* () {
        const role = input.subagent_type ?? "general"
        if (!["coordinator", "intake", "architect", "scheduler", "worker", "reviewer"].includes(role)) {
          if (input.execution_id)
            return yield* new CoreTool.Failure({
              message: "execution_id is only valid for a Static Workflow coordinator task",
            })
          if (input.task_id !== undefined || input.command !== undefined)
            return yield* new CoreTool.Failure({
              message:
                "task_id and command are only valid for Static Workflow roles. To continue an ordinary agent, use SendMessage with its ID or name as the to field.",
            })
          const output = yield* CoreTool.settle(
            ordinaryTask,
            {
              type: "tool-call",
              id: context.toolCallID,
              name: "Task",
              input,
            },
            context,
          )
          return { structured: output.structured, content: output.content.filter((part) => part.type === "text") }
        }
        const project = yield* projectService.get(location.project.id)
        if (!project) return yield* new CoreTool.Failure({ message: `Project not found: ${location.project.id}` })
        const parent = yield* sessions.message(context.assistantMessageID)
        if (parent?.sessionID !== context.sessionID || parent.message.type !== "assistant")
          return yield* new CoreTool.Failure({ message: "Static Workflow requires the current V2 assistant message" })
        const model = parent.message.model
        // Static Workflow keeps its existing Task implementation, role registry,
        // execution binding, and background dispatcher. Only the V2 call is adapted.
        return yield* Effect.gen(function* () {
          const task = yield* workflow.task()
          const output = yield* task.execute(
            {
              ...input,
              subagent_type: role,
              background: input.run_in_background ?? input.background,
            },
            {
              sessionID: SessionID.make(String(context.sessionID)),
              messageID: MessageID.make(String(context.assistantMessageID)),
              callID: context.toolCallID,
              agent: String(context.agent),
              abort: new AbortController().signal,
              messages: [],
              extra: {
                promptOps: workflow.prompts,
                coordinatorModel: { providerID: model.providerID, modelID: model.id },
                coordinatorVariant: model.variant,
                ...(steering ? { coordinatorSteering: true } : {}),
              },
              metadata: (progress) => context.onProgress?.({ structured: progress, content: [] }) ?? Effect.void,
              ask: (request) =>
                (context.permissionSource ?? permission)
                  .assert({
                    sessionID: context.sessionID,
                    agent: context.agent,
                    action: request.permission,
                    resources: request.patterns,
                    save: request.always,
                    source: { type: "tool", messageID: context.assistantMessageID, callID: context.toolCallID },
                    metadata: request.metadata,
                  })
                  .pipe(Effect.orDie),
            },
          )
          return { structured: output, content: [{ type: "text" as const, text: output.output }] }
        }).pipe(
          Effect.provideService(InstanceRef, { directory: location.directory, worktree: project.worktree, project }),
          Effect.provideService(WorkspaceRef, location.workspaceID),
          Effect.catchCause((cause) => {
            if (Cause.hasInterruptsOnly(cause)) return Effect.failCause(cause)
            const error = Cause.squash(cause)
            if (error instanceof PermissionV2.UpdatedInputError) return Effect.die(error)
            return Effect.fail(
              error instanceof PermissionV2.BlockedError ||
                error instanceof PermissionV2.CorrectedError ||
                error instanceof PermissionV2.DeclinedError
                ? error
                : new CoreTool.Failure({ message: error instanceof Error ? error.message : String(error) }),
            )
          }),
        )
      }),
  })
}

function makeCoordinatorTool(
  definition: Pick<LegacyTool.Def, "id" | "description" | "parameters" | "jsonSchema">,
  resolve: Effect.Effect<LegacyTool.Def>,
  location: Location.Info,
  projectService: Project.Interface,
  permission: PermissionV2.Interface,
) {
  return CoreTool.make({
    description: definition.description,
    input: Schema.Unknown,
    inputJsonSchema: inputSchema(definition),
    output: LegacyOutput,
    alwaysLoad: true,
    toModelOutput: ({ output }) => [{ type: "text" as const, text: output.output }],
    execute: (rawInput, context) =>
      Effect.gen(function* () {
        yield* permission
          .assert({
            sessionID: context.sessionID,
            agent: context.agent,
            action: definition.id,
            resources: ["*"],
            save: ["*"],
            source: {
              type: "tool",
              messageID: context.assistantMessageID,
              callID: context.toolCallID,
            },
            metadata: { input: rawInput },
          })
          .pipe(
            Effect.mapError((error) => {
              if (
                error instanceof PermissionV2.BlockedError ||
                error instanceof PermissionV2.CorrectedError ||
                error instanceof PermissionV2.DeclinedError
              )
                return error
              return new CoreTool.Failure({ message: error instanceof Error ? error.message : String(error) })
            }),
          )

        const input = yield* Schema.decodeUnknownEffect(definition.parameters)(rawInput).pipe(
          Effect.mapError((error) => new CoreTool.Failure({ message: `Invalid tool input: ${error.message}` })),
        )

        const project = yield* projectService.get(location.project.id)
        if (!project) return yield* new CoreTool.Failure({ message: `Project not found: ${location.project.id}` })
        const instance: InstanceContext = {
          directory: location.directory,
          worktree: project.worktree,
          project,
        }
        const legacyContext: LegacyTool.Context = {
          sessionID: SessionID.make(String(context.sessionID)),
          messageID: MessageID.make(String(context.assistantMessageID)),
          agent: String(context.agent),
          abort: new AbortController().signal,
          callID: context.toolCallID,
          extra: {},
          messages: [],
          metadata: () => Effect.void,
          ask: () => Effect.void,
        }
        return yield* resolve.pipe(
          Effect.flatMap((tool) => tool.execute(input, legacyContext)),
          Effect.provideService(InstanceRef, instance),
        )
      }),
  })
}

export const node = (input: AdapterInput) =>
  makeLocationNode({
    name: "tool/coordinator-v2",
    layer: layer(input),
    deps: [
      ToolRegistry.toolsNode,
      PermissionV2.node,
      Location.node,
      Project.node,
      Agent.node,
      Truncate.node,
      AgentV2.node,
      TaskTool.node,
      TaskOutputTool.node,
      TaskStopTool.node,
      SendMessageTool.locationNode,
      ListAgentsTool.node,
      CrossSession.node,
      Session.node,
      SessionStore.node,
      TeamStore.node,
      BackgroundJob.node,
      Database.node,
      ToolOutputStore.node,
    ],
  })

export * as CoordinatorV2Tools from "./coordinator-v2"
