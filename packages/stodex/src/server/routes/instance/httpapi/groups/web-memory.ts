import { Schema } from "effect"
import { HttpApi, HttpApiEndpoint, HttpApiGroup, OpenApi } from "effect/unstable/httpapi"
import { WebMemory } from "@stodex-ai/schema/web-memory"
import { ConflictError } from "@stodex-ai/protocol/errors"
import { Authorization } from "../middleware/authorization"
import { InstanceContextMiddleware } from "../middleware/instance-context"
import {
  WorkspaceRoutingMiddleware,
  WorkspaceRoutingQuery,
  WorkspaceRoutingQueryFields,
} from "../middleware/workspace-routing"

export class WebMemoryError extends Schema.ErrorClass<WebMemoryError>("WebMemoryError")(
  { message: Schema.String },
  { httpApiStatus: 400 },
) {}

const PathQuery = Schema.Struct({ ...WorkspaceRoutingQueryFields, path: Schema.String })

export const WebMemoryApi = HttpApi.make("webMemory").add(
  HttpApiGroup.make("webMemory")
    .add(
      HttpApiEndpoint.get("list", "/web/memory", {
        query: WorkspaceRoutingQuery,
        success: WebMemory.Panel,
        error: WebMemoryError,
      }).annotateMerge(
        OpenApi.annotations({
          identifier: "webMemory.list",
          summary: "Read the CLI memory selector for this directory",
        }),
      ),
      HttpApiEndpoint.get("browse", "/web/memory/folder", {
        query: PathQuery,
        success: WebMemory.Listing,
        error: WebMemoryError,
      }).annotateMerge(
        OpenApi.annotations({ identifier: "webMemory.browse", summary: "Browse only recognized memory folders" }),
      ),
      HttpApiEndpoint.get("read", "/web/memory/file", {
        query: PathQuery,
        success: WebMemory.Content,
        error: WebMemoryError,
      }).annotateMerge(
        OpenApi.annotations({ identifier: "webMemory.read", summary: "Read full text from a recognized memory file" }),
      ),
      HttpApiEndpoint.put("save", "/web/memory/file", {
        query: WorkspaceRoutingQuery,
        payload: WebMemory.Save,
        success: WebMemory.Content,
        error: [WebMemoryError, ConflictError],
      }).annotateMerge(
        OpenApi.annotations({
          identifier: "webMemory.save",
          summary: "Save recognized memory text with existence and content conflict checks",
        }),
      ),
    )
    .middleware(InstanceContextMiddleware)
    .middleware(WorkspaceRoutingMiddleware)
    .middleware(Authorization),
)
