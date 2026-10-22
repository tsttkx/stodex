import { Schema } from "effect"
import { WorkflowSavePayload, WorkflowSaveOutcome } from "./dynamic-workflow"
import { HttpApi, HttpApiEndpoint, HttpApiGroup, OpenApi } from "effect/unstable/httpapi"
import { Authorization } from "../middleware/authorization"
import { InstanceContextMiddleware } from "../middleware/instance-context"
import { WorkspaceRoutingMiddleware, WorkspaceRoutingQueryFields } from "../middleware/workspace-routing"

// 协调器流水线状态的只读快照面：TUI/Web 的任务可视化数据源。
// 快照按需拉取（收到 coordinator.updated 事件后刷新），不做流式推送——
// 状态在 SQLite 里是权威且便宜可读的，推全量状态只会重复造一套同步机制。

export const CoordinatorStateQuery = Schema.Struct({
  ...WorkspaceRoutingQueryFields,
  /** 解析该会话绑定的执行实例（TUI 传当前会话 ID）。 */
  sessionID: Schema.optional(Schema.String),
  /** 直接指定执行实例（优先于 sessionID）。 */
  executionID: Schema.optional(Schema.String),
  /** Include persisted terminal runs for the Workflow history browser. */
  history: Schema.optional(Schema.Literal("include")),
})

export const CoordinatorTaskSnapshot = Schema.Struct({
  id: Schema.String,
  title: Schema.String,
  /** 公开状态（pending/running/pending_review/completed/blocked/cancelled） */
  status: Schema.String,
  /** 细粒度状态机状态（worker_running / reviewer_issued / …） */
  stateKind: Schema.String,
  retryCount: Schema.Number,
  reviewEscalated: Schema.Boolean,
  reviewMode: Schema.optional(Schema.String),
  phase: Schema.optional(Schema.Number),
  phaseName: Schema.optional(Schema.String),
  dependencies: Schema.Array(Schema.String),
  blockedReason: Schema.optional(Schema.String),
  /** blocked 的机器可判定原因；旧执行中的普通 blocked 可能省略。 */
  blockedCode: Schema.optional(
    Schema.Literals([
      "needs_input",
      "infrastructure",
      "production_failed",
      "missing_output",
      "unchanged_output",
      "missing_evidence",
      "review_failed",
      "dependency_cancelled",
      "invalid_spec",
    ]),
  ),
  dispatchRole: Schema.optional(Schema.String),
  dispatchSince: Schema.optional(Schema.Number),
  /** Current scheduler wait, derived from the persisted graph and dispatch state. */
  waitReason: Schema.optional(Schema.String),
}).annotate({ identifier: "CoordinatorTaskSnapshot" })

export const CoordinatorJobSnapshot = Schema.Struct({
  id: Schema.String,
  taskID: Schema.String,
  role: Schema.String,
  status: Schema.String,
  createdAt: Schema.optional(Schema.Number),
  startedAt: Schema.optional(Schema.Number),
  finishedAt: Schema.optional(Schema.Number),
  error: Schema.optional(Schema.String),
  /** Reviewer's claim; not scheduler acceptance. */
  reviewVerdict: Schema.optional(Schema.String),
  acceptance: Schema.optional(Schema.Literals(["accepted", "rejected", "unsubmitted", "unknown"])),
  acceptanceReason: Schema.optional(Schema.String),
}).annotate({ identifier: "CoordinatorJobSnapshot" })

export const CoordinatorExecutionSnapshot = Schema.Struct({
  id: Schema.String,
  status: Schema.String,
  label: Schema.optional(Schema.String),
  description: Schema.optional(Schema.String),
  createdAt: Schema.Number,
  finishedAt: Schema.optional(Schema.Finite),
  graphRevision: Schema.Number,
}).annotate({ identifier: "CoordinatorExecutionSnapshot" })

export const CoordinatorRunSnapshot = Schema.Struct({
  execution: CoordinatorExecutionSnapshot,
  tasks: Schema.Array(CoordinatorTaskSnapshot),
  jobs: Schema.Array(CoordinatorJobSnapshot),
}).annotate({ identifier: "CoordinatorRunSnapshot" })

export const CoordinatorState = Schema.Struct({
  // 旧的单 execution 字段继续保留，供现有消费者读取当前绑定或显式指定的 execution。
  // 无执行实例时省略字段（不是 null）：hey-api 对 anyOf-null 的折叠会把可空性从生成类型里吞掉。
  execution: Schema.optional(CoordinatorExecutionSnapshot),
  tasks: Schema.Array(CoordinatorTaskSnapshot),
  jobs: Schema.Array(CoordinatorJobSnapshot),
  /** 当前范围的 Static Workflow，默认仅活跃，history=include 时包含历史；最新优先。 */
  executions: Schema.Array(CoordinatorRunSnapshot),
}).annotate({ identifier: "CoordinatorState" })

export const CoordinatorControlPayload = Schema.Struct({
  /** 解析该会话绑定的执行实例；省略则取项目最新未结束执行。 */
  sessionID: Schema.optional(Schema.String),
  /** 直接指定执行实例（优先于 sessionID）。 */
  executionID: Schema.optional(Schema.String),
  action: Schema.Literals(["retry_task", "cancel_task", "clarify_task", "pause", "resume", "cancel_execution"]),
  taskID: Schema.optional(Schema.String),
  /** UI Agent controls apply only while this exact job is the task's active dispatch. */
  expectedJobID: Schema.optional(Schema.String),
  /** clarify_task 的用户答复，或 retry_task 的可选补充说明。 */
  clarification: Schema.optional(Schema.String),
  reason: Schema.optional(Schema.String),
  /** resume 时显式允许继续同一任务图 revision；必须同时提供非空 reason。 */
  allowUnchanged: Schema.optional(Schema.Boolean),
}).annotate({ identifier: "CoordinatorControlPayload" })

export const CoordinatorControlOutcome = Schema.Struct({
  ok: Schema.Boolean,
  /** 任务动作 = 任务新状态；执行动作 = 执行新状态。 */
  status: Schema.optional(Schema.String),
  reason: Schema.optional(Schema.String),
}).annotate({ identifier: "CoordinatorControlOutcome" })

export const CoordinatorApi = HttpApi.make("coordinator").add(
  HttpApiGroup.make("coordinator")
    .add(HttpApiEndpoint.post("save", "/experimental/coordinator/save", {
      query: Schema.Struct({ ...WorkspaceRoutingQueryFields }),
      payload: WorkflowSavePayload,
      success: WorkflowSaveOutcome,
    }).annotateMerge(OpenApi.annotations({ identifier: "experimental.coordinator.save", summary: "Save the Static Workflow task graph for reuse" })))
    .add(
      HttpApiEndpoint.get("state", "/experimental/coordinator/state", {
        query: CoordinatorStateQuery,
        success: CoordinatorState,
      }).annotateMerge(
        OpenApi.annotations({
          identifier: "experimental.coordinator.state",
          summary: "Coordinator execution state",
          description:
            "Read-only snapshots of active coordinator executions for this instance, plus backward-compatible fields for the selected execution: execution status, per-task runtime states (including review tier escalation), and jobs.",
        }),
      ),
    )
    .add(
      HttpApiEndpoint.post("control", "/experimental/coordinator/control", {
        query: Schema.Struct({ ...WorkspaceRoutingQueryFields }),
        payload: CoordinatorControlPayload,
        success: CoordinatorControlOutcome,
      }).annotateMerge(
        OpenApi.annotations({
          identifier: "experimental.coordinator.control",
          summary: "Coordinator control action",
          description:
            "User-initiated control actions on the coordinator state machine: retry/cancel/clarify a task, pause/resume/cancel the execution. Clarification goes straight into the state machine — no agent relays the user's decision.",
        }),
      ),
    )
    .annotateMerge(OpenApi.annotations({ title: "coordinator", description: "Coordinator pipeline state routes." }))
    .middleware(InstanceContextMiddleware)
    .middleware(WorkspaceRoutingMiddleware)
    .middleware(Authorization),
)
