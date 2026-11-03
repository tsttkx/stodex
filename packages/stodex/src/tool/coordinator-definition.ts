export * as CoordinatorDefinition from "./coordinator-definition"

import { Schema } from "effect"
import { DEFAULT_MAX_CONCURRENCY, MAX_CONCURRENCY_CAP } from "@stodex-ai/workflow-engine/constants"

export const ExecutionParams = Schema.Struct({
  mode: Schema.optional(
    Schema.Union([
      Schema.Literal("ensure"),
      Schema.Literal("new"),
      Schema.Literal("list"),
      Schema.Literal("use"),
      Schema.Literal("attach"),
      Schema.Literal("import_legacy"),
    ]),
  ).annotate({ description: "ensure/new create clean executions; import_legacy is the only legacy copy path." }),
  execution_id: Schema.optional(Schema.String).annotate({ description: "Required by mode=use or mode=attach." }),
  allow_parallel: Schema.optional(Schema.Boolean).annotate({
    description: "Explicitly allow mode=new while the current execution is still active.",
  }),
  label: Schema.optional(Schema.String).annotate({
    description:
      "Short English Workflow name in lowercase kebab-case, e.g. bilibili-recsys-design. Use description for the task summary. This name is display metadata, not the execution_id or a path.",
  }),
  description: Schema.optional(Schema.String).annotate({
    description: "Independent one-sentence Workflow summary in Chinese or English according to the conversation.",
  }),
  max_concurrency: Schema.optional(
    Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: MAX_CONCURRENCY_CAP })),
  ).annotate({
    description: `Maximum concurrent agent calls for this Static Workflow, from 1 to ${MAX_CONCURRENCY_CAP}. Defaults to ${DEFAULT_MAX_CONCURRENCY}.`,
  }),
})

export const GraphParams = Schema.Struct({
  source: Schema.optional(Schema.String).annotate({
    description: "Task graph JSON inside the project or current execution plan. Omit to inspect revision.",
  }),
  expected_revision: Schema.optional(Schema.Number).annotate({
    description: "Required with source. The publish fails if another graph revision won the race.",
  }),
})

export const StatusParams = Schema.Struct({})

export const ControlParams = Schema.Struct({
  action: Schema.Union([
    Schema.Literal("pause"),
    Schema.Literal("resume"),
    Schema.Literal("cancel_execution"),
    Schema.Literal("cancel_task"),
    Schema.Literal("retry_task"),
    Schema.Literal("clarify_task"),
    Schema.Literal("approve_phase"),
  ]).annotate({
    description:
      "pause: take effect immediately — kill in-flight workers/reviewers (uncommitted work discarded, no retry cost; " +
      "committed artifacts kept), then hold for replanning; " +
      "resume: continue a paused execution — reconciliation re-dispatches from stable states; " +
      "cancel_execution: terminate the whole execution — terminal, cannot be resumed; " +
      "cancel_task: terminate one DAG node permanently (dependents will block until the blueprint changes); " +
      "retry_task: reset the node's retry allowance and requeue it with the supplied clarification. " +
      "clarify_task: save the user's answer and release a task blocked on needs_input; does not bypass other failures. " +
      "approve_phase: only after the user explicitly accepts the pending phase checkpoint, approve phase_id at graph_revision. Never infer approval from silence or a prior blueprint approval.",
  }),
  task_id: Schema.optional(Schema.String).annotate({
    description: "Required by cancel_task, retry_task and clarify_task.",
  }),
  clarification: Schema.optional(Schema.String).annotate({
    description: "User's answer or revised requirements. Required by clarify_task; passed to the next worker on retry_task.",
  }),
  phase_id: Schema.optional(Schema.Number),
  graph_revision: Schema.optional(Schema.Number),
  reason: Schema.optional(Schema.String).annotate({
    description:
      "Optional user-facing reason recorded in the execution event log. Required when resume sets allow_unchanged=true.",
  }),
  allow_unchanged: Schema.optional(Schema.Boolean).annotate({
    description:
      "Resume only: explicitly continue the same graph revision. Requires a non-empty reason; otherwise resume requires a newly published revision.",
  }),
})

export const Execution = {
  id: "coordinator_execution",
  description:
    "Static Workflow creation entry point. It only creates or resolves an isolated execution and never launches hidden background work. After each new execution, the host must make a visible task call with subagent_type=coordinator and the exact execution_id. Use this—not the Dynamic JavaScript workflow tool—when the user explicitly requests Static Workflow.",
  parameters: ExecutionParams,
}

export const Graph = {
  id: "coordinator_graph",
  description:
    "Inspect or atomically publish the current execution task graph. Publishing validates the graph and uses revision CAS before waking the programmatic Reactor.",
  parameters: GraphParams,
}

export const Status = {
  id: "coordinator_status",
  description:
    "Progress overview for this session's isolated execution: static task graph, authoritative SQLite runtime, and matching live jobs.",
  parameters: StatusParams,
}

export const Control = {
  id: "coordinator_control",
  description: [
    "Execution-level control for the coordinator: pause (immediate — kills in-flight work, keeps committed artifacts, holds for replanning),",
    "resume (continue from paused only after a new graph revision; unchanged revisions require allow_unchanged=true plus reason), cancel_execution (terminate the whole execution; terminal).",
    "All transitions are CAS-guarded in SQLite and bump the control epoch, which fences stale dispatches.",
  ].join(" "),
  parameters: ControlParams,
}
