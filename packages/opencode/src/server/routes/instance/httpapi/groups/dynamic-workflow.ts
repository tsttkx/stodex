import { Schema } from "effect"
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
  workflowName: Schema.String,
  status: Schema.Literals(["running", "completed", "failed", "killed"]),
  phases: Schema.Array(Schema.Struct({
    title: Schema.String,
    status: Schema.Literals(["running", "done"]),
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
}).annotate({ identifier: "DynamicWorkflowRunProgress" })

export const DynamicWorkflowState = Schema.Struct({
  runs: Schema.Array(DynamicWorkflowRunProgress),
  named: Schema.Array(Schema.String),
}).annotate({ identifier: "DynamicWorkflowState" })

export const DynamicWorkflowControlPayload = Schema.Struct({
  action: Schema.Literals(["kill", "kill_agent"]),
  runId: Schema.String,
  agentId: Schema.optional(Schema.Number),
}).annotate({ identifier: "DynamicWorkflowControlPayload" })

export const DynamicWorkflowControlOutcome = Schema.Struct({
  ok: Schema.Boolean,
  reason: Schema.optional(Schema.String),
}).annotate({ identifier: "DynamicWorkflowControlOutcome" })

export const DynamicWorkflowApi = HttpApi.make("dynamic-workflow").add(
  HttpApiGroup.make("dynamicWorkflow")
    .add(
      HttpApiEndpoint.get("state", "/experimental/dynamic-workflow/state", {
        query: Schema.Struct({ ...WorkspaceRoutingQueryFields }),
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
        description: "Kill a dynamic run or one running ordinary agent. This does not control the coordinator pipeline.",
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
