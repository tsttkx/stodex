import { DynamicWorkflowEvent } from "@opencode-ai/schema/dynamic-workflow-event"
import type { WorkflowInput } from "@opencode-ai/workflow-engine"
import { WORKFLOW_DIR_NAME } from "@opencode-ai/workflow-engine/named"
import { Cause, Effect, Schema } from "effect"
import { EffectBridge } from "@/effect/bridge"
import { EventV2Bridge } from "@/event-v2-bridge"
import { InstanceState } from "@/effect/instance-state"
import { Session } from "@/session/session"
import { SessionID } from "@/session/schema"
import type { DynamicWorkflowHost } from "@/dynamic-workflow/runtime"
import { TaskTool, type TaskPromptOps } from "./task"
import { Tool } from "./tool"
import { RuntimeFlags } from "@/effect/runtime-flags"
import { Permission } from "@/permission"
import {
  DYNAMIC_WORKFLOW_APPROVAL_SCOPE,
  DynamicWorkflowPermissionRequiredError,
  isDynamicWorkflowInteractive,
} from "@/dynamic-workflow/permission"

const Parameters = Schema.Struct({
  script: Schema.optional(Schema.String).annotate({ description: "Self-contained JavaScript workflow source" }),
  name: Schema.optional(Schema.String).annotate({
    description: `Named workflow from ${WORKFLOW_DIR_NAME}, with .claude/workflows compatibility`,
  }),
  scriptPath: Schema.optional(Schema.String).annotate({ description: "Workflow script path inside the project" }),
  args: Schema.optional(Schema.Unknown).annotate({ description: "JSON value exposed to the script as args" }),
  resumeFromRunId: Schema.optional(Schema.String).annotate({ description: "Resume a previous run from its journal" }),
  description: Schema.optional(Schema.String).annotate({ description: "Short invocation description" }),
  title: Schema.optional(Schema.String).annotate({ description: "Progress panel title" }),
  maxConcurrency: Schema.optional(Schema.Number).annotate({
    description: "Maximum concurrent agent calls, from 1 to 16. Defaults to 3",
  }),
})

const DESCRIPTION = `Execute a CCB-compatible Dynamic Workflow script that orchestrates ordinary Stodex agents.

This tool launches Dynamic Workflow only. Never use it for a request explicitly asking for Static Workflow, even when a fixed JavaScript file already exists or its name contains "static". Static Workflow is the coordinator state machine and starts with coordinator_execution, followed by intake/architect planning and coordinator_control resume.

The script runs in the background and may call agent(), parallel(), pipeline(), phase(), log(), and workflow(). Use JavaScript syntax only: no imports, TypeScript annotations, interfaces, enums, or extra exports. A script may contain exactly one plain-literal export const meta and should return its final value at top level.

Use the exact CCB hook signatures:
- agent(prompt: string, opts?: { label?: string, phase?: string, schema?: object, model?: string, isolation?: "worktree", agentType?: string }): Promise<unknown>
- parallel(thunks: Array<() => Promise<unknown>>): Promise<unknown[]>
- pipeline(items: unknown[], ...stages: Array<(previous: unknown, item: unknown, index: number) => Promise<unknown>>): Promise<unknown[]>

The prompt is always the first agent() argument. To select an agent, write agent("task prompt", { agentType: "plan" }). Never write agent("plan", "task prompt"); the role-first form is not a CCB Workflow API. pipeline() always takes an array as its first argument, never a label string.

Provide script inline, name for ${WORKFLOW_DIR_NAME}, or scriptPath inside the project. Named workflows also fall back to .claude/workflows. Use resumeFromRunId to replay completed agent calls from the journal.

agentType selects an ordinary Stodex agent such as general, explore, or plan. Coordinator state-machine roles (intake, architect, scheduler, worker, reviewer) are isolated from Dynamic Workflows and run as general instead. Unknown CCB agent types also fall back to general.

Concurrency defaults to 3 with a hard cap of 16. Before setting a non-default value, ask the user unless they already specified the concurrency in this session. Use /workflow to inspect and control runs.`

export const WorkflowTool = Tool.define(
  "workflow",
  Effect.gen(function* () {
    const taskInfo = yield* TaskTool
    const task = yield* Tool.init(taskInfo)
    const sessions = yield* Session.Service
    const events = yield* EventV2Bridge.Service
    const flags = yield* RuntimeFlags.Service

    return {
      description: DESCRIPTION,
      parameters: Parameters,
      execute: (params: Schema.Schema.Type<typeof Parameters>, ctx: Tool.Context) =>
        Effect.gen(function* () {
          const instance = yield* InstanceState.context
          const bridge = yield* EffectBridge.make()
          if ([params.name, params.title, params.description].some(isStaticWorkflowLabel)) {
            return yield* Effect.fail(
              new Error(
                'The workflow tool launches Dynamic Workflow only, but this invocation is labeled Static Workflow. Start Static Workflow with coordinator_execution, run intake/architect planning, then use coordinator_control({ action: "resume" }). Do not disguise a Dynamic JavaScript run by naming it static.',
              ),
            )
          }
          const { getDynamicWorkflowRuntime } = yield* Effect.promise(() => import("@/dynamic-workflow/runtime"))
          const runtime = getDynamicWorkflowRuntime(instance.directory)
          const prepared = yield* Effect.tryPromise({
            try: () => runtime.prepare(params as WorkflowInput),
            catch: (error) => (error instanceof Error ? error : new Error(String(error))),
          })
          const source = params.name ?? params.scriptPath ?? "inline"
          const session = yield* sessions.get(ctx.sessionID)
          const interactive = isDynamicWorkflowInteractive(flags.client, prepared.grantKey, session.permission ?? [])
          if (
            !interactive &&
            Permission.evaluate("workflow.start", prepared.grantKey, session.permission ?? []).action !== "allow"
          ) {
            return yield* Effect.fail(
              new DynamicWorkflowPermissionRequiredError({
                workflowID: prepared.workflowID,
                permission: "workflow.start",
                patterns: [prepared.grantKey],
                toolID: "workflow",
              }),
            )
          }
          if (interactive) {
            yield* ctx.ask({
              permission: "workflow.start",
              patterns: [prepared.grantKey],
              always: [prepared.grantKey],
              metadata: {
                description: params.description ?? params.title ?? source,
                approvalScope: DYNAMIC_WORKFLOW_APPROVAL_SCOPE,
                approvalSessionID: ctx.sessionID,
                dynamicWorkflow: true,
                workflowKind: "dynamic",
                workflowID: prepared.workflowID,
                sourceHash: prepared.sourceHash,
                capabilityHash: prepared.capabilityHash,
              },
            })
          }
          const ops = ctx.extra?.promptOps as TaskPromptOps | undefined
          if (!ops) return yield* Effect.fail(new Error("WorkflowTool requires promptOps in ctx.extra"))
          const host: DynamicWorkflowHost = {
            task,
            bridge,
            context: ctx,
            sessions,
            interactive,
            publishUpdated(runId) {
              bridge.fork(
                events
                  .publish(DynamicWorkflowEvent.Event.Updated, {
                    directory: instance.directory,
                    runId,
                  })
                  .pipe(Effect.ignore),
              )
            },
            notifyFinished(run, message) {
              bridge.fork(
                notifyDynamicWorkflowMainAgent({
                  sessions,
                  ops,
                  sessionID: ctx.sessionID,
                  agent: ctx.agent,
                  message,
                }).pipe(
                  Effect.catchCause((cause) =>
                    Effect.logError("failed to notify main agent after Dynamic Workflow finished", {
                      runId: run.runId,
                      sessionID: ctx.sessionID,
                      cause: Cause.pretty(cause),
                    }),
                  ),
                ),
              )
            },
          }
          const result = yield* Effect.tryPromise({
            try: () => runtime.launch(prepared, host),
            catch: (error) => (error instanceof Error ? error : new Error(String(error))),
          })
          return {
            title: params.description ?? params.title ?? `Dynamic Workflow: ${source}`,
            metadata: { runId: result.runId, scriptPath: result.scriptPath, sessionTurnBoundary: true },
            output: [
              "Dynamic Workflow started in the background.",
              `run_id: ${result.runId}`,
              `workflow: ${params.name ?? params.title ?? "workflow"}`,
              `script: ${result.scriptPath ?? `<inline run ${result.runId}>`}`,
              "",
              "Completion will be reported automatically. Do not poll or wait; yield control to the user now.",
              "Use /workflow for live progress and controls.",
            ].join("\n"),
          }
        }).pipe(Effect.orDie),
    }
  }),
)

export function isStaticWorkflowLabel(value: string | undefined) {
  return value ? /^(?:static(?:\s+workflow)?|静态(?:工作流)?)(?:\s|[:：·]|$)/i.test(value.trim()) : false
}

export function notifyDynamicWorkflowMainAgent(input: {
  sessions: Pick<Session.Interface, "get">
  ops: Pick<TaskPromptOps, "prompt">
  sessionID: SessionID
  agent: string
  message: string
}) {
  return Effect.gen(function* () {
    const session = yield* input.sessions.get(input.sessionID)
    yield* input.ops.prompt({
      sessionID: input.sessionID,
      agent: session.agent ?? input.agent,
      parts: [{ type: "text", synthetic: true, text: input.message }],
    })
  })
}
