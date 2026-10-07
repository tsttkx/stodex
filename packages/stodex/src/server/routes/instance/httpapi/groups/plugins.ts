import { Schema } from "effect"
import { HttpApi, HttpApiEndpoint, HttpApiGroup, OpenApi } from "effect/unstable/httpapi"
import { Authorization } from "../middleware/authorization"
import { InstanceContextMiddleware } from "../middleware/instance-context"
import { WorkspaceRoutingMiddleware, WorkspaceRoutingQuery } from "../middleware/workspace-routing"

export const PluginScope = Schema.Literals(["project", "global"])
export const ManagedPlugin = Schema.Struct({
  spec: Schema.String,
  source: Schema.String,
  scope: PluginScope,
  kind: Schema.Literals(["server", "tui"]),
  options: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)),
  editable: Schema.Boolean,
})
export const PluginManagementState = Schema.Struct({
  directory: Schema.String,
  entries: Schema.Array(ManagedPlugin),
  errors: Schema.Array(Schema.String),
})
export const PluginInstallInput = Schema.Struct({
  spec: Schema.String.check(Schema.isMinLength(1)),
  scope: PluginScope,
  force: Schema.optional(Schema.Boolean),
})
export const PluginUninstallInput = Schema.Struct({
  source: Schema.String.check(Schema.isMinLength(1)),
  spec: Schema.String.check(Schema.isMinLength(1)),
})
export class PluginManagementError extends Schema.ErrorClass<PluginManagementError>("PluginManagementError")(
  { message: Schema.String },
  { httpApiStatus: 400 },
) {}

export const PluginsApi = HttpApi.make("plugin").add(
  HttpApiGroup.make("plugin")
    .add(
      HttpApiEndpoint.get("list", "/plugin", {
        query: WorkspaceRoutingQuery,
        success: PluginManagementState,
        error: PluginManagementError,
      }).annotateMerge(
        OpenApi.annotations({ identifier: "plugin.list", summary: "List configured plugins by exact source" }),
      ),
      HttpApiEndpoint.post("install", "/plugin/install", {
        query: WorkspaceRoutingQuery,
        payload: PluginInstallInput,
        success: Schema.Struct({
          directory: Schema.String,
          items: Schema.Array(
            Schema.Struct({
              file: Schema.String,
              kind: Schema.Literals(["server", "tui"]),
              mode: Schema.Literals(["noop", "add", "replace"]),
            }),
          ),
        }),
        error: PluginManagementError,
      }).annotateMerge(
        OpenApi.annotations({ identifier: "plugin.install", summary: "Install a plugin using the CLI installer" }),
      ),
      HttpApiEndpoint.post("uninstall", "/plugin/uninstall", {
        query: WorkspaceRoutingQuery,
        payload: PluginUninstallInput,
        success: Schema.Struct({ changed: Schema.Boolean }),
        error: PluginManagementError,
      }).annotateMerge(
        OpenApi.annotations({
          identifier: "plugin.uninstall",
          summary: "Remove a plugin from its exact configuration source",
        }),
      ),
    )
    .middleware(InstanceContextMiddleware)
    .middleware(WorkspaceRoutingMiddleware)
    .middleware(Authorization),
)
