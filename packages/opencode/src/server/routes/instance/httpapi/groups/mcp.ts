import { MCP } from "@/mcp"
import { ConfigMcpProject } from "@/config/mcp-project"
import { ConfigMCPV1 } from "@opencode-ai/core/v1/config/mcp"
import { SessionID } from "@/session/schema"
import { Schema } from "effect"
import { HttpApi, HttpApiEndpoint, HttpApiError, HttpApiGroup, OpenApi } from "effect/unstable/httpapi"
import { McpServerNotFoundError } from "../errors"
import { Authorization } from "../middleware/authorization"
import { InstanceContextMiddleware } from "../middleware/instance-context"
import { WorkspaceRoutingMiddleware, WorkspaceRoutingQuery } from "../middleware/workspace-routing"
import { described } from "./metadata"

export const AddPayload = Schema.Struct({
  name: Schema.String,
  config: ConfigMCPV1.Info,
})
export const SessionPayload = Schema.Struct({
  servers: Schema.Record(Schema.String, ConfigMCPV1.Info),
  strict: Schema.Boolean,
})
export const ToolCallPayload = Schema.Struct({
  name: Schema.String,
  input: Schema.Record(Schema.String, Schema.Unknown),
})

export const StatusMap = Schema.Record(Schema.String, MCP.Status)
export const AuthStartResponse = Schema.Struct({
  authorizationUrl: Schema.String,
  oauthState: Schema.String,
})
export const AuthCallbackPayload = Schema.Struct({
  code: Schema.String,
})
export const AuthRemoveResponse = Schema.Struct({
  success: Schema.Literal(true),
})
export class UnsupportedOAuthError extends Schema.ErrorClass<UnsupportedOAuthError>("McpUnsupportedOAuthError")(
  { error: Schema.String },
  { httpApiStatus: 400 },
) {}
export class McpToolNotFoundError extends Schema.ErrorClass<McpToolNotFoundError>("McpToolNotFoundError")(
  { name: Schema.String, available: Schema.Array(Schema.String) },
  { httpApiStatus: 404 },
) {}
export class McpToolCallError extends Schema.ErrorClass<McpToolCallError>("McpToolCallError")(
  { error: Schema.String },
  { httpApiStatus: 400 },
) {}

export const McpPaths = {
  status: "/mcp",
  inspect: "/mcp/inspect",
  project: "/mcp/project",
  enabled: "/mcp/:name/enabled",
  auth: "/mcp/:name/auth",
  authCallback: "/mcp/:name/auth/callback",
  authAuthenticate: "/mcp/:name/auth/authenticate",
  connect: "/mcp/:name/connect",
  disconnect: "/mcp/:name/disconnect",
  session: "/mcp/session/:sessionID",
  sessionTool: "/mcp/session/:sessionID/tool",
} as const

export const McpApi = HttpApi.make("mcp")
  .add(
    HttpApiGroup.make("mcp")
      .add(
        HttpApiEndpoint.get("project", McpPaths.project, {
          query: WorkspaceRoutingQuery,
          success: ConfigMcpProject.ProjectInfo,
        }).annotateMerge(OpenApi.annotations({ identifier: "mcp.project", summary: "Inspect project MCP approvals and configuration errors" })),
        HttpApiEndpoint.put("approveProject", McpPaths.project, {
          query: WorkspaceRoutingQuery,
          payload: Schema.Struct({ name: Schema.String, choice: Schema.Literals(["yes", "yes_all", "no"]) }),
          success: Schema.Boolean,
          error: McpServerNotFoundError,
        }).annotateMerge(OpenApi.annotations({ identifier: "mcp.approveProject", summary: "Save a project MCP approval and connect approved servers" })),
        HttpApiEndpoint.get("inspect", McpPaths.inspect, {
          query: WorkspaceRoutingQuery,
          success: Schema.Record(Schema.String, MCP.ServerDetails),
        }).annotateMerge(OpenApi.annotations({
          identifier: "mcp.inspect",
          summary: "Inspect MCP servers and cached tool definitions",
        })),
        HttpApiEndpoint.put("setEnabled", McpPaths.enabled, {
          params: { name: Schema.String },
          query: WorkspaceRoutingQuery,
          payload: Schema.Struct({ enabled: Schema.Boolean }),
          success: Schema.Boolean,
          error: McpServerNotFoundError,
        }).annotateMerge(OpenApi.annotations({
          identifier: "mcp.setEnabled",
          summary: "Persist MCP enabled state and update its connection",
        })),
        HttpApiEndpoint.get("status", McpPaths.status, {
          query: WorkspaceRoutingQuery,
          success: described(Schema.Record(Schema.String, MCP.Status), "MCP server status"),
        }).annotateMerge(
          OpenApi.annotations({
            identifier: "mcp.status",
            summary: "Get MCP status",
            description: "Get the status of all Model Context Protocol (MCP) servers.",
          }),
        ),
        HttpApiEndpoint.post("add", McpPaths.status, {
          query: WorkspaceRoutingQuery,
          payload: AddPayload,
          success: described(StatusMap, "MCP server added successfully"),
          error: HttpApiError.BadRequest,
        }).annotateMerge(
          OpenApi.annotations({
            identifier: "mcp.add",
            summary: "Add MCP server",
            description: "Dynamically add a new Model Context Protocol (MCP) server to the system.",
          }),
        ),
        HttpApiEndpoint.post("sessionConfigure", McpPaths.session, {
          params: { sessionID: SessionID },
          query: WorkspaceRoutingQuery,
          payload: SessionPayload,
          success: described(StatusMap, "Session MCP servers configured successfully"),
          error: HttpApiError.BadRequest,
        }).annotateMerge(
          OpenApi.annotations({
            identifier: "mcp.session.configure",
            summary: "Configure MCP servers for one session",
            description: "Apply process-local MCP configuration to a single active session.",
          }),
        ),
        HttpApiEndpoint.delete("sessionRelease", McpPaths.session, {
          params: { sessionID: SessionID },
          query: WorkspaceRoutingQuery,
          success: described(Schema.Boolean, "Session MCP servers released successfully"),
        }).annotateMerge(
          OpenApi.annotations({
            identifier: "mcp.session.release",
            summary: "Release MCP servers for one session",
            description: "Close process-local MCP connections owned by a single session.",
          }),
        ),
        HttpApiEndpoint.post("sessionToolCall", McpPaths.sessionTool, {
          params: { sessionID: SessionID },
          query: WorkspaceRoutingQuery,
          payload: ToolCallPayload,
          success: described(Schema.Unknown, "MCP tool result"),
          error: [McpToolNotFoundError, McpToolCallError],
        }).annotateMerge(
          OpenApi.annotations({
            identifier: "mcp.session.tool.call",
            summary: "Call an MCP tool for one session",
            description: "Call a connected session-scoped MCP tool without routing through the model tool registry.",
          }),
        ),
        HttpApiEndpoint.post("authStart", McpPaths.auth, {
          params: { name: Schema.String },
          query: WorkspaceRoutingQuery,
          success: described(AuthStartResponse, "OAuth flow started"),
          error: [UnsupportedOAuthError, McpServerNotFoundError],
        }).annotateMerge(
          OpenApi.annotations({
            identifier: "mcp.auth.start",
            summary: "Start MCP OAuth",
            description: "Start OAuth authentication flow for a Model Context Protocol (MCP) server.",
          }),
        ),
        HttpApiEndpoint.post("authCallback", McpPaths.authCallback, {
          params: { name: Schema.String },
          query: WorkspaceRoutingQuery,
          payload: AuthCallbackPayload,
          success: described(MCP.Status, "OAuth authentication completed"),
          error: [HttpApiError.BadRequest, McpServerNotFoundError],
        }).annotateMerge(
          OpenApi.annotations({
            identifier: "mcp.auth.callback",
            summary: "Complete MCP OAuth",
            description:
              "Complete OAuth authentication for a Model Context Protocol (MCP) server using the authorization code.",
          }),
        ),
        HttpApiEndpoint.post("authAuthenticate", McpPaths.authAuthenticate, {
          params: { name: Schema.String },
          query: WorkspaceRoutingQuery,
          success: described(MCP.Status, "OAuth authentication completed"),
          error: [UnsupportedOAuthError, McpServerNotFoundError],
        }).annotateMerge(
          OpenApi.annotations({
            identifier: "mcp.auth.authenticate",
            summary: "Authenticate MCP OAuth",
            description: "Start OAuth flow and wait for callback (opens browser).",
          }),
        ),
        HttpApiEndpoint.delete("authRemove", McpPaths.auth, {
          params: { name: Schema.String },
          query: WorkspaceRoutingQuery,
          success: described(AuthRemoveResponse, "OAuth credentials removed"),
          error: McpServerNotFoundError,
        }).annotateMerge(
          OpenApi.annotations({
            identifier: "mcp.auth.remove",
            summary: "Remove MCP OAuth",
            description: "Remove OAuth credentials for an MCP server.",
          }),
        ),
        HttpApiEndpoint.post("connect", McpPaths.connect, {
          params: { name: Schema.String },
          query: WorkspaceRoutingQuery,
          success: described(Schema.Boolean, "MCP server connected successfully"),
          error: McpServerNotFoundError,
        }).annotateMerge(
          OpenApi.annotations({
            identifier: "mcp.connect",
            description: "Connect an MCP server.",
          }),
        ),
        HttpApiEndpoint.post("disconnect", McpPaths.disconnect, {
          params: { name: Schema.String },
          query: WorkspaceRoutingQuery,
          success: described(Schema.Boolean, "MCP server disconnected successfully"),
          error: McpServerNotFoundError,
        }).annotateMerge(
          OpenApi.annotations({
            identifier: "mcp.disconnect",
            description: "Disconnect an MCP server.",
          }),
        ),
      )
      .annotateMerge(
        OpenApi.annotations({
          title: "mcp",
          description: "Experimental HttpApi MCP routes.",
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
