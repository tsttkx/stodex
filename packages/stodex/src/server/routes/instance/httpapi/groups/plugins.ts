import { Schema } from "effect"
import { Listing, MarketSubmission } from "@stodex-ai/core/plugin/marketplace"
import { Catalog, MarketDefinition, MarketLimit, Preview, Source } from "@stodex-ai/core/plugin/market-source"
import { ConfigMCPV1 } from "@stodex-ai/core/v1/config/mcp"
import { Hook } from "@stodex-ai/schema/hook"
import { WebHooks } from "@stodex-ai/schema/web-hooks"
import { HttpApi, HttpApiEndpoint, HttpApiGroup, OpenApi } from "effect/unstable/httpapi"
import { Authorization } from "../middleware/authorization"
import { InstanceContextMiddleware } from "../middleware/instance-context"
import { WorkspaceRoutingMiddleware, WorkspaceRoutingQuery } from "../middleware/workspace-routing"

export const PluginScope = Schema.Literals(["project", "global"])
const name = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(96))
const content = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(1_000_000))
export const ResourceInput = Schema.Union([
  Schema.Struct({ kind: Schema.Literals(["skill","command"]), name, description: Schema.String, content }),
  Schema.Struct({ kind: Schema.Literal("command-markdown"), name, content }),
  Schema.Struct({ kind: Schema.Literal("skill-directory"), directory: Schema.String }),
  Schema.Struct({ kind: Schema.Literal("mcp"), name, config: ConfigMCPV1.Info }),
  Schema.Struct({ kind: Schema.Literal("hook"), event: WebHooks.Entry.fields.event, matcher: Schema.String, config: Hook.Persisted }),
])
const ResourceOrigin = Schema.Struct({ kind: Schema.Literals(["directory","plugin","mcp","command"]), name: Schema.String, path: Schema.String, scope: PluginScope, plugin: Schema.optional(Schema.String) })
export type ResourceOrigin = typeof ResourceOrigin.Type
export const ManagedPlugin = Schema.Struct({
  spec: Schema.String,
  source: Schema.String,
  scope: PluginScope,
  kind: Schema.Literals(["server", "tui"]),
  options: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)),
  editable: Schema.Boolean,
  enabled: Schema.optional(Schema.Boolean),
})
export const PluginManagementState = Schema.Struct({
  directory: Schema.String,
  entries: Schema.Array(ManagedPlugin),
  personal: Schema.optional(Schema.Array(Listing)),
  errors: Schema.Array(Schema.String),
})
const Contribution = Schema.Struct({ name: Schema.String, description: Schema.optional(Schema.String) })
const PluginDetails = Schema.Struct({
  publisher: Schema.optional(Schema.String),
  version: Schema.optional(Schema.String),
  unavailable: Schema.optional(Schema.Array(MarketLimit)),
  contributions: Schema.Struct({
    mcp: Schema.Array(Contribution),
    skills: Schema.Array(Contribution),
    commands: Schema.Array(Contribution),
    prompts: Schema.optional(Schema.Array(Contribution)),
    agents: Schema.Array(Contribution),
  }),
})
export const PluginInstallInput = Schema.Struct({
  spec: Schema.String.check(Schema.isMinLength(1)),
  scope: PluginScope,
  force: Schema.optional(Schema.Boolean),
  revision: Schema.optional(Schema.String),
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
      HttpApiEndpoint.get("resourceOrigins", "/plugin/resources/origins", {
        query: WorkspaceRoutingQuery, success: Schema.Array(ResourceOrigin), error: PluginManagementError,
      }).annotateMerge(OpenApi.annotations({ identifier: "plugin.resourceOrigins", summary: "Locate configured resources and their contributing plugins" })),
      HttpApiEndpoint.post("createResources", "/plugin/resources", {
        query: WorkspaceRoutingQuery,
        payload: Schema.Struct({ scope: PluginScope, resources: Schema.Array(ResourceInput).check(Schema.isMinLength(1), Schema.isMaxLength(100)) }),
        success: Schema.Struct({ files: Schema.Array(Schema.String) }), error: PluginManagementError,
      }).annotateMerge(OpenApi.annotations({ identifier: "plugin.createResources", summary: "Create local skills, slash commands, MCP servers or hooks" })),
      HttpApiEndpoint.get("markets", "/plugin/markets", {
        query: WorkspaceRoutingQuery, success: Schema.Array(MarketDefinition), error: PluginManagementError,
      }).annotateMerge(OpenApi.annotations({ identifier: "plugin.markets", summary: "List additional marketplace sources" })),
      HttpApiEndpoint.get("submission", "/plugin/submission", {
        query: Schema.Struct({ ...WorkspaceRoutingQuery.fields, id: Schema.String }), success: MarketSubmission, error: PluginManagementError,
      }).annotateMerge(OpenApi.annotations({ identifier: "plugin.submission", summary: "Preview the public manifest of an authored resource plugin" })),
      HttpApiEndpoint.post("addMarket", "/plugin/markets/add", {
        query: WorkspaceRoutingQuery, payload: Schema.Struct({ location: Schema.String, acknowledged: Schema.Literal(true) }),
        success: MarketDefinition, error: PluginManagementError,
      }).annotateMerge(OpenApi.annotations({ identifier: "plugin.addMarket", summary: "Subscribe to a marketplace" })),
      HttpApiEndpoint.post("removeMarket", "/plugin/markets/remove", {
        query: WorkspaceRoutingQuery, payload: Schema.Struct({ id: Source }), success: Schema.Boolean, error: PluginManagementError,
      }).annotateMerge(OpenApi.annotations({ identifier: "plugin.removeMarket", summary: "Remove a marketplace subscription" })),
      HttpApiEndpoint.get("browser", "/plugin/builtin/browser", {
        query: WorkspaceRoutingQuery, success: Schema.Boolean, error: PluginManagementError,
      }).annotateMerge(OpenApi.annotations({ identifier: "plugin.browser", summary: "Read sidebar browser availability" })),
      HttpApiEndpoint.post("setBrowser", "/plugin/builtin/browser", {
        query: WorkspaceRoutingQuery, payload: Schema.Struct({ enabled: Schema.Boolean }), success: Schema.Boolean, error: PluginManagementError,
      }).annotateMerge(OpenApi.annotations({ identifier: "plugin.setBrowser", summary: "Enable or disable the built-in sidebar browser" })),
      HttpApiEndpoint.post("toggle", "/plugin/toggle", {
        query: WorkspaceRoutingQuery, payload: Schema.Struct({ ...PluginUninstallInput.fields, enabled: Schema.Boolean }),
        success: Schema.Struct({ changed: Schema.Boolean }), error: PluginManagementError,
      }).annotateMerge(OpenApi.annotations({ identifier: "plugin.toggle", summary: "Enable or disable an installed plugin in its configuration source" })),
      HttpApiEndpoint.get("market", "/plugin/market", {
        query: Schema.Struct({ ...WorkspaceRoutingQuery.fields, source: Source, refresh: Schema.optional(Schema.Literal("true")) }),
        success: Catalog, error: PluginManagementError,
      }).annotateMerge(OpenApi.annotations({ identifier: "plugin.market", summary: "Read or refresh one public marketplace" })),
      HttpApiEndpoint.get("marketDetails", "/plugin/market/details", {
        query: Schema.Struct({ ...WorkspaceRoutingQuery.fields, source: Source, name: Schema.String }),
        success: Preview, error: PluginManagementError,
      }).annotateMerge(OpenApi.annotations({ identifier: "plugin.marketDetails", summary: "Inspect a marketplace plugin and its host requirements" })),
      HttpApiEndpoint.get("list", "/plugin", {
        query: WorkspaceRoutingQuery,
        success: PluginManagementState,
        error: PluginManagementError,
      }).annotateMerge(
        OpenApi.annotations({ identifier: "plugin.list", summary: "List configured plugins by exact source" }),
      ),
      HttpApiEndpoint.get("details", "/plugin/details", {
        query: Schema.Struct({ ...WorkspaceRoutingQuery.fields, folder: Schema.String }),
        success: PluginDetails,
        error: PluginManagementError,
      }).annotateMerge(
        OpenApi.annotations({ identifier: "plugin.details", summary: "Read a local plugin's declarations without loading the plugin" }),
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
      HttpApiEndpoint.post("unlist", "/plugin/unlist", {
        query: WorkspaceRoutingQuery,
        payload: Schema.Struct({ id: Schema.String, revision: Schema.String }),
        success: Schema.Boolean, error: PluginManagementError,
      }).annotateMerge(OpenApi.annotations({ identifier: "plugin.unlist", summary: "Remove an authored plugin from the personal marketplace" })),
    )
    .middleware(InstanceContextMiddleware)
    .middleware(WorkspaceRoutingMiddleware)
    .middleware(Authorization),
)
