export * as Agent from "./agent"

import { Schema } from "effect"
import { optional } from "./schema"
import { Model } from "./model"
import { Permission } from "./permission"
import { Hook } from "./hook"
import { Provider } from "./provider"
import { PositiveInt, statics } from "./schema"

export const ID = Schema.String.pipe(Schema.brand("AgentV2.ID"))
export type ID = typeof ID.Type

export const Color = Schema.Union([
  Schema.String.check(Schema.isPattern(/^#[0-9a-fA-F]{6}$/)),
  Schema.Literals(["primary", "secondary", "accent", "success", "warning", "error", "info"]),
]).annotate({ identifier: "Agent.Color" })
export type Color = typeof Color.Type

export const PermissionMode = Schema.Literals([
  "default",
  "acceptEdits",
  "auto",
  "dontAsk",
  "bypassPermissions",
  "plan",
])
export type PermissionMode = typeof PermissionMode.Type

export const McpServer = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("stdio").pipe(optional),
    command: Schema.String,
    args: Schema.Array(Schema.String).pipe(optional),
    env: Schema.Record(Schema.String, Schema.String).pipe(optional),
    cwd: Schema.String.pipe(optional),
  }),
  Schema.Struct({
    type: Schema.Literals(["http", "sse", "ws"]),
    url: Schema.String,
    headers: Schema.Record(Schema.String, Schema.String).pipe(optional),
    headersHelper: Schema.String.pipe(optional),
    oauth: Schema.Union([
      Schema.Literal(false),
      Schema.Struct({
        clientId: Schema.String.pipe(optional),
        callbackPort: PositiveInt.pipe(optional),
        authServerMetadataUrl: Schema.String.pipe(optional),
      }),
    ]).pipe(optional),
  }),
])
export const McpServers = Schema.Array(Schema.Union([Schema.String, Schema.Record(Schema.String, McpServer)]))
export const DefinitionSource = Schema.Struct({
  kind: Schema.Literals(["project", "user", "plugin", "inline", "managed"]),
  path: Schema.String.pipe(optional),
})

export interface Info extends Schema.Schema.Type<typeof Info> {}
export const Info = Schema.Struct({
  id: ID,
  model: Model.Ref.pipe(optional),
  modelSetting: Schema.String.pipe(optional),
  definitionSource: DefinitionSource.pipe(optional),
  permissionMode: PermissionMode.pipe(optional),
  tools: Schema.Array(Schema.String).pipe(optional),
  disallowedTools: Schema.Array(Schema.String).pipe(optional),
  skills: Schema.Array(Schema.String).pipe(optional),
  mcpServers: McpServers.pipe(optional),
  request: Provider.Request,
  system: Schema.String.pipe(optional),
  description: Schema.String.pipe(optional),
  mode: Schema.Literals(["subagent", "primary", "all"]),
  hidden: Schema.Boolean,
  color: Color.pipe(optional),
  steps: PositiveInt.pipe(optional),
  memory: Schema.Literals(["user", "project", "local"]).pipe(optional),
  background: Schema.Boolean.pipe(optional),
  isolation: Schema.Literal("worktree").pipe(optional),
  permissions: Permission.Ruleset,
  hooks: Hook.Info.pipe(optional),
})
  .annotate({ identifier: "AgentV2.Info" })
  .pipe(
    statics((schema) => ({
      empty: (id: ID) =>
        schema.make({ id, request: { headers: {}, body: {} }, mode: "all", hidden: false, permissions: [] }),
    })),
  )
