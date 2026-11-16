import { Schema } from "effect"
import { HttpApi, HttpApiEndpoint, HttpApiGroup, OpenApi } from "effect/unstable/httpapi"
import { ContextReport } from "@stodex-ai/schema/context-report"
import { SessionID } from "@/session/schema"
import { Authorization } from "../middleware/authorization"
import { InstanceContextMiddleware } from "../middleware/instance-context"
import {
  WorkspaceRoutingMiddleware,
  WorkspaceRoutingQuery,
  WorkspaceRoutingQueryFields,
} from "../middleware/workspace-routing"
import { ConflictError } from "@stodex-ai/protocol/errors"

export class WebSessionReadError extends Schema.ErrorClass<WebSessionReadError>("WebSessionReadError")(
  { message: Schema.String },
  { httpApiStatus: 400 },
) {}

export const ContextReportQuery = Schema.Struct({
  ...WorkspaceRoutingQueryFields,
  sessionID: Schema.optional(SessionID),
  providerID: Schema.optional(Schema.String),
  modelID: Schema.optional(Schema.String),
})
export const SessionPlanResult = Schema.Struct({ path: Schema.String, exists: Schema.Boolean, content: Schema.String })
export const SessionPlanSave = Schema.Struct({ content: Schema.String, expectedContent: Schema.String })
export const UsageFact = Schema.Struct({
  sessionID: Schema.String,
  created: Schema.Finite,
  role: Schema.Literals(["user", "assistant"]),
  model: Schema.String,
  input: Schema.Finite,
  output: Schema.Finite,
  cacheRead: Schema.Finite,
  cacheWrite: Schema.Finite,
  cost: Schema.Finite,
  tools: Schema.Finite,
})

export const WebSessionContextPlanApi = HttpApi.make("webSession").add(
  HttpApiGroup.make("webSession")
    .add(
      HttpApiEndpoint.get("usageFacts", "/web/activity/usage", {
        success: Schema.Array(UsageFact),
        error: WebSessionReadError,
      }).annotateMerge(
        OpenApi.annotations({
          identifier: "webSession.usageFacts",
          summary: "Read recorded usage from root conversations without returning their contents",
        }),
      ),
      HttpApiEndpoint.get("context", "/web/session/context", {
        query: ContextReportQuery,
        success: ContextReport,
        error: WebSessionReadError,
      }).annotateMerge(
        OpenApi.annotations({
          identifier: "webSession.context",
          summary: "Read the same context report as the CLI without creating a session",
        }),
      ),
      HttpApiEndpoint.get("plan", "/web/session/:sessionID/plan", {
        params: Schema.Struct({ sessionID: SessionID }),
        query: WorkspaceRoutingQuery,
        success: SessionPlanResult,
        error: WebSessionReadError,
      }).annotateMerge(
        OpenApi.annotations({ identifier: "webSession.plan", summary: "Read the current session's canonical plan" }),
      ),
      HttpApiEndpoint.put("savePlan", "/web/session/:sessionID/plan", {
        params: Schema.Struct({ sessionID: SessionID }),
        query: WorkspaceRoutingQuery,
        payload: SessionPlanSave,
        success: SessionPlanResult,
        error: [WebSessionReadError, ConflictError],
      }).annotateMerge(
        OpenApi.annotations({
          identifier: "webSession.savePlan",
          summary: "Save only this session's plan with a content conflict check",
        }),
      ),
    )
    .middleware(InstanceContextMiddleware)
    .middleware(WorkspaceRoutingMiddleware)
    .middleware(Authorization),
)
