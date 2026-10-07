import { Schema } from "effect"
import { HttpApi, HttpApiEndpoint, HttpApiGroup, OpenApi } from "effect/unstable/httpapi"
import { WebHooks } from "@stodex-ai/schema/web-hooks"
import { Authorization } from "../middleware/authorization"
import { InstanceContextMiddleware } from "../middleware/instance-context"
import { WorkspaceRoutingMiddleware, WorkspaceRoutingQuery } from "../middleware/workspace-routing"

export class WebHooksError extends Schema.ErrorClass<WebHooksError>("WebHooksError")(
  { message: Schema.String },
  { httpApiStatus: 400 },
) {}

export const WebHooksApi = HttpApi.make("webHooks").add(
  HttpApiGroup.make("webHooks")
    .add(
      HttpApiEndpoint.get("list", "/web/hooks", {
        query: WorkspaceRoutingQuery,
        success: WebHooks.Result,
        error: WebHooksError,
      }).annotateMerge(
        OpenApi.annotations({
          identifier: "webHooks.list",
          summary: "Read configured hook definitions and their actual configuration sources",
          description: "Read-only location-scoped configuration. Does not execute hooks or create a session.",
        }),
      ),
    )
    .middleware(InstanceContextMiddleware)
    .middleware(WorkspaceRoutingMiddleware)
    .middleware(Authorization),
)
