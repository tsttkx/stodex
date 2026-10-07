import { SessionID } from "@/session/schema"
import { Schema } from "effect"
import { HttpApi, HttpApiEndpoint, HttpApiError, HttpApiGroup, OpenApi } from "effect/unstable/httpapi"
import { InvalidRequestError } from "../errors"
import { Authorization } from "../middleware/authorization"
import { InstanceContextMiddleware } from "../middleware/instance-context"
import { WorkspaceRoutingMiddleware, WorkspaceRoutingQuery } from "../middleware/workspace-routing"

export const InsightsReportID = Schema.String.check(Schema.isUUID())
export const InsightsReport = Schema.Struct({
  id: InsightsReportID,
  sessionID: SessionID,
  html: Schema.String,
}).annotate({ identifier: "WebInsightsReport" })

export const WebInsightsApi = HttpApi.make("webInsights").add(
  HttpApiGroup.make("webInsights")
    .add(
      HttpApiEndpoint.post("generate", "/session/:sessionID/insights", {
        params: { sessionID: SessionID },
        query: WorkspaceRoutingQuery,
        success: InsightsReport,
        error: [InvalidRequestError, HttpApiError.NotFound],
      }).annotateMerge(
        OpenApi.annotations({
          identifier: "webInsights.generate",
          summary: "Generate the shared CLI insights report",
          description:
            "Analyze this server's session history using the selected session's existing side-question model boundary.",
        }),
      ),
      HttpApiEndpoint.get("report", "/session/:sessionID/insights/:reportID", {
        params: { sessionID: SessionID, reportID: InsightsReportID },
        query: WorkspaceRoutingQuery,
        success: InsightsReport,
        error: [InvalidRequestError, HttpApiError.NotFound],
      }).annotateMerge(
        OpenApi.annotations({
          identifier: "webInsights.report",
          summary: "Read a generated insights report",
          description: "Read only a report generated for this session; arbitrary filesystem paths are not accepted.",
        }),
      ),
    )
    .middleware(InstanceContextMiddleware)
    .middleware(WorkspaceRoutingMiddleware)
    .middleware(Authorization),
)
