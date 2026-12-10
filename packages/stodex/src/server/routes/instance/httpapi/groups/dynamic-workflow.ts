import { Schema } from "effect"
import { Workbench } from "@stodex-ai/schema/workbench"
import { HttpApi, HttpApiEndpoint, HttpApiGroup, OpenApi } from "effect/unstable/httpapi"
import { Authorization } from "../middleware/authorization"
import { InstanceContextMiddleware } from "../middleware/instance-context"
import { WorkspaceRoutingMiddleware, WorkspaceRoutingQueryFields } from "../middleware/workspace-routing"

export const DynamicWorkflowAgentProgress = Schema.Struct({
  id: Schema.Number,
  label: Schema.optional(Schema.String),
  phase: Schema.optional(Schema.String),
  agentType: Schema.optional(Schema.String),
  status: Schema.Literals(["running", "done"]),
  resultKind: Schema.optional(Schema.String),
  outputShape: Schema.optional(Schema.Literals(["text", "object"])),
  model: Schema.optional(Schema.String),
  tokenCount: Schema.optional(Schema.Number),
  toolCount: Schema.optional(Schema.Number),
  sessionId: Schema.optional(Schema.String),
}).annotate({ identifier: "DynamicWorkflowAgentProgress" })

export const DynamicWorkflowRunProgress = Schema.Struct({
  runId: Schema.String,
  runDirectory: Schema.optional(Schema.String),
  hostSessionID: Schema.optional(Schema.String),
  workflowName: Schema.String,
  canvas: Schema.optional(Workbench.RunOrigin),
  archive: Schema.optional(Workbench.OutputArchive),
  status: Schema.Literals(["running", "completed", "failed", "killed"]),
  paused: Schema.optional(Schema.Boolean),
  phases: Schema.Array(Schema.Struct({
    title: Schema.String,
    status: Schema.Literals(["running", "done", "killed"]),
  })),
  declaredPhases: Schema.Array(Schema.String),
  currentPhase: Schema.NullOr(Schema.String),
  agents: Schema.Array(DynamicWorkflowAgentProgress),
  agentCount: Schema.Number,
  returnValue: Schema.optional(Schema.Unknown),
  error: Schema.optional(Schema.String),
  startedAt: Schema.Number,
  description: Schema.optional(Schema.String),
  updatedAt: Schema.Number,
  nodeTrace: Schema.optional(Schema.Array(Workbench.NodeTrace)),
}).annotate({ identifier: "DynamicWorkflowRunProgress" })

export const DynamicWorkflowState = Schema.Struct({
  runs: Schema.Array(DynamicWorkflowRunProgress),
  named: Schema.Array(Schema.String),
}).annotate({ identifier: "DynamicWorkflowState" })

export const DynamicWorkflowControlPayload = Schema.Struct({
  action: Schema.Literals(["kill", "kill_agent", "restart_agent", "pause", "resume"]),
  runId: Schema.String,
  sessionID: Schema.String,
  agentId: Schema.optional(Schema.Number),
}).annotate({ identifier: "DynamicWorkflowControlPayload" })

export const DynamicWorkflowControlOutcome = Schema.Struct({
  ok: Schema.Boolean,
  reason: Schema.optional(Schema.String),
}).annotate({ identifier: "DynamicWorkflowControlOutcome" })

export const DynamicWorkflowRelaunchPayload = Schema.Struct({
  runId: Schema.String,
  sessionID: Schema.String,
  mode: Schema.Literals(["resume", "rerun"]),
}).annotate({ identifier: "DynamicWorkflowRelaunchPayload" })

export const DynamicWorkflowRelaunchOutcome = Schema.Struct({
  ok: Schema.Boolean,
  runId: Schema.optional(Schema.String),
  reason: Schema.optional(Schema.String),
}).annotate({ identifier: "DynamicWorkflowRelaunchOutcome" })

export const WorkflowSavePayload = Schema.Struct({
  runId: Schema.String,
  sessionID: Schema.String,
  name: Schema.String,
  scope: Schema.Literals(["project", "personal"]),
}).annotate({ identifier: "WorkflowSavePayload" })

export const WorkflowSaveOutcome = Schema.Struct({
  ok: Schema.Boolean,
  path: Schema.optional(Schema.String),
  reason: Schema.optional(Schema.String),
}).annotate({ identifier: "WorkflowSaveOutcome" })

export const DynamicWorkflowApi = HttpApi.make("dynamic-workflow").add(
  HttpApiGroup.make("dynamicWorkflow")
    .add(HttpApiEndpoint.post("relaunch", "/experimental/dynamic-workflow/relaunch", {
      query: Schema.Struct({ ...WorkspaceRoutingQueryFields }),
      payload: DynamicWorkflowRelaunchPayload,
      success: DynamicWorkflowRelaunchOutcome,
    }).annotateMerge(OpenApi.annotations({ identifier: "experimental.dynamicWorkflow.relaunch", summary: "Resume or rerun a terminated Dynamic Workflow in its host session" })))
    .add(HttpApiEndpoint.post("save", "/experimental/dynamic-workflow/save", {
      query: Schema.Struct({ ...WorkspaceRoutingQueryFields }),
      payload: WorkflowSavePayload,
      success: WorkflowSaveOutcome,
    }).annotateMerge(OpenApi.annotations({ identifier: "experimental.dynamicWorkflow.save", summary: "Save the executed Dynamic Workflow script for reuse" })))
    .add(
      HttpApiEndpoint.get("state", "/experimental/dynamic-workflow/state", {
        query: Schema.Struct({ ...WorkspaceRoutingQueryFields, runId: Schema.optional(Schema.String) }),
        success: DynamicWorkflowState,
      }).annotateMerge(OpenApi.annotations({
        identifier: "experimental.dynamicWorkflow.state",
        summary: "Dynamic Workflow state",
        description: "CCB-compatible Dynamic Workflow runs, phases, and ordinary-agent progress.",
      })),
    )
    .add(
      HttpApiEndpoint.get("named", "/experimental/dynamic-workflow/named", {
        query: Schema.Struct({ ...WorkspaceRoutingQueryFields }),
        success: Schema.Array(Schema.String),
      }).annotateMerge(OpenApi.annotations({
        identifier: "experimental.dynamicWorkflow.named",
        summary: "Named Dynamic Workflows",
      })),
    )
    .add(
      HttpApiEndpoint.post("control", "/experimental/dynamic-workflow/control", {
        query: Schema.Struct({ ...WorkspaceRoutingQueryFields }),
        payload: DynamicWorkflowControlPayload,
        success: DynamicWorkflowControlOutcome,
      }).annotateMerge(OpenApi.annotations({
        identifier: "experimental.dynamicWorkflow.control",
        summary: "Control a Dynamic Workflow",
        description: "Stop, pause or resume a dynamic run, or stop/restart one running agent. This does not control the coordinator pipeline.",
      })),
    )
    .annotateMerge(OpenApi.annotations({
      title: "Dynamic Workflows",
      description: "Independent CCB-compatible script workflow routes.",
    }))
    .middleware(InstanceContextMiddleware)
    .middleware(WorkspaceRoutingMiddleware)
    .middleware(Authorization),
)
