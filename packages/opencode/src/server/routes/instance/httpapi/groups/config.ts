import { Config } from "@/config/config"
import { ConfigV1 } from "@opencode-ai/core/v1/config/config"
import { ConfigPermissionV1 } from "@opencode-ai/core/v1/config/permission"
import { ConfigOutputStyle } from "@opencode-ai/core/config/output-style"
import { Provider } from "@/provider/provider"
import { Schema } from "effect"
import { HttpApi, HttpApiEndpoint, HttpApiError, HttpApiGroup, HttpApiSchema, OpenApi } from "effect/unstable/httpapi"
import { Authorization } from "../middleware/authorization"
import { InstanceContextMiddleware } from "../middleware/instance-context"
import { WorkspaceRoutingMiddleware, WorkspaceRoutingQuery } from "../middleware/workspace-routing"
import { described } from "./metadata"

const root = "/config"

export const PermissionSource = Schema.Literals(["userSettings", "projectSettings", "localSettings"])

export const PermissionMode = Schema.Literals(["acceptEdits", "bypassPermissions", "default", "dontAsk", "plan"])

export const PermissionSourcePayload = Schema.Struct({
  permission: ConfigPermissionV1.Info,
  permissionMode: Schema.optional(PermissionMode),
})

export const StatusLinePayload = Schema.Struct({
  input: Schema.Record(Schema.String, Schema.Unknown),
})

export const StatusLineResult = Schema.Struct({
  configured: Schema.Boolean,
  text: Schema.String.pipe(Schema.optional),
  padding: Schema.Number.pipe(Schema.optional),
})

export const DoctorDiagnosticResult = Schema.Struct({
  installationType: Schema.String,
  version: Schema.String,
  installationPath: Schema.String,
  invokedBinary: Schema.String,
  configInstallMethod: Schema.String,
  packageManager: Schema.String.pipe(Schema.optional),
  ripgrepStatus: Schema.Struct({
    working: Schema.Boolean,
    mode: Schema.Literals(["system", "builtin"]),
    systemPath: Schema.NullOr(Schema.String),
  }),
  multipleInstallations: Schema.Array(
    Schema.Struct({
      type: Schema.String,
      path: Schema.String,
    }),
  ),
  warnings: Schema.Array(
    Schema.Struct({
      issue: Schema.String,
      fix: Schema.String,
    }),
  ),
  environmentVariables: Schema.Array(
    Schema.Struct({
      name: Schema.String,
      status: Schema.Literals(["capped", "error"]),
      message: Schema.String,
    }),
  ),
  pluginErrors: Schema.Array(Schema.String),
  agentParseErrors: Schema.Array(
    Schema.Struct({
      path: Schema.String,
      error: Schema.String,
    }),
  ),
})

export const ConfigApi = HttpApi.make("config")
  .add(
    HttpApiGroup.make("config")
      .add(
        HttpApiEndpoint.get("get", root, {
          query: WorkspaceRoutingQuery,
          success: described(ConfigV1.Info, "Get config info"),
        }).annotateMerge(
          OpenApi.annotations({
            identifier: "config.get",
            summary: "Get configuration",
            description: "Retrieve the current OpenCode configuration settings and preferences.",
          }),
        ),
        HttpApiEndpoint.patch("update", root, {
          query: WorkspaceRoutingQuery,
          payload: ConfigV1.Info,
          success: described(ConfigV1.Info, "Successfully updated config"),
          error: HttpApiError.BadRequest,
        }).annotateMerge(
          OpenApi.annotations({
            identifier: "config.update",
            summary: "Update configuration",
            description: "Update OpenCode configuration settings and preferences.",
          }),
        ),
        HttpApiEndpoint.get("permissionSourceGet", `${root}/permission-source/:source`, {
          params: { source: PermissionSource },
          query: WorkspaceRoutingQuery,
          success: described(PermissionSourcePayload, "Permission settings for one Claude-compatible source"),
        }).annotateMerge(
          OpenApi.annotations({
            identifier: "config.permissionSource.get",
            summary: "Get permission settings source",
            description: "Retrieve the exact user, project, or local permission settings source.",
          }),
        ),
        HttpApiEndpoint.put("permissionSourceUpdate", `${root}/permission-source/:source`, {
          params: { source: PermissionSource },
          query: WorkspaceRoutingQuery,
          payload: PermissionSourcePayload,
          success: described(PermissionSourcePayload, "Updated permission settings source"),
          error: HttpApiError.BadRequest,
        }).annotateMerge(
          OpenApi.annotations({
            identifier: "config.permissionSource.update",
            summary: "Update permission settings source",
            description: "Replace permission settings in one exact user, project, or local source.",
          }),
        ),
        HttpApiEndpoint.get("providers", `${root}/providers`, {
          query: WorkspaceRoutingQuery,
          success: described(Provider.ConfigProvidersResult, "List of providers"),
        }).annotateMerge(
          OpenApi.annotations({
            identifier: "config.providers",
            summary: "List config providers",
            description: "Get a list of all configured AI providers and their default models.",
          }),
        ),
        HttpApiEndpoint.get("outputStyles", `${root}/output-styles`, {
          query: WorkspaceRoutingQuery,
          success: described(Schema.Array(ConfigOutputStyle.Info), "List output styles"),
        }).annotateMerge(
          OpenApi.annotations({
            identifier: "config.outputStyles",
            summary: "List output styles",
            description: "List built-in and project/user Claude-compatible output styles.",
          }),
        ),
        HttpApiEndpoint.post("statusLine", `${root}/statusline`, {
          query: WorkspaceRoutingQuery,
          payload: StatusLinePayload,
          success: described(StatusLineResult, "Rendered custom status line"),
        }).annotateMerge(
          OpenApi.annotations({
            identifier: "config.statusLine",
            summary: "Render custom status line",
            description: "Execute the configured Claude-compatible statusLine command with structured stdin.",
          }),
        ),
        HttpApiEndpoint.get("doctor", `${root}/doctor`, {
          query: WorkspaceRoutingQuery,
          success: described(DoctorDiagnosticResult, "Local installation and configuration diagnostics"),
        }).annotateMerge(
          OpenApi.annotations({
            identifier: "config.doctor",
            summary: "Run local diagnostics",
            description:
              "Inspect the local Stodex installation, process, search binary, runtime environment, and plugin errors without contacting update services.",
          }),
        ),
        HttpApiEndpoint.post("reloadPlugins", `${root}/reload-plugins`, {
          query: WorkspaceRoutingQuery,
          success: HttpApiSchema.NoContent,
        }).annotateMerge(
          OpenApi.annotations({
            identifier: "config.reloadPlugins",
            summary: "Reload plugins",
            description: "Reload configured plugins and apply their current hooks and extensions.",
          }),
        ),
      )
      .annotateMerge(
        OpenApi.annotations({
          title: "config",
          description: "Experimental HttpApi config routes.",
        }),
      )
      .middleware(InstanceContextMiddleware)
      .middleware(WorkspaceRoutingMiddleware)
      .middleware(Authorization),
  )
  .annotateMerge(
    OpenApi.annotations({
      title: "opencode experimental HttpApi",
      version: "0.0.1",
      description: "Experimental HttpApi surface for selected instance routes.",
    }),
  )
