export * as ConfigAgent from "./agent"

import { Schema, SchemaGetter } from "effect"
import { Agent } from "@opencode-ai/schema/agent"
import { Permission } from "@opencode-ai/schema/permission"
import { ConfigProvider } from "./provider"
import { PositiveInt } from "../schema"
import { ConfigHook } from "./hook"

export const Color = Schema.Union([
  Schema.String.check(Schema.isPattern(/^#[0-9a-fA-F]{6}$/)),
  Schema.Literals(["primary", "secondary", "accent", "success", "warning", "error", "info"]),
])

export const ToolList = Schema.Union([Schema.String, Schema.Array(Schema.String)]).pipe(
  Schema.decodeTo(Schema.Array(Schema.String), {
    decode: SchemaGetter.transform((value) =>
      (typeof value === "string" ? value.split(/,(?![^(]*\))/) : value).map((item) => item.trim()).filter(Boolean),
    ),
    encode: SchemaGetter.passthrough(),
  }),
)
export const PermissionMode = Schema.Union([Agent.PermissionMode, Schema.Literal("manual")]).pipe(
  Schema.decodeTo(Agent.PermissionMode, {
    decode: SchemaGetter.transform((value) => (value === "manual" ? "default" : value)),
    encode: SchemaGetter.passthrough(),
  }),
)

export class Info extends Schema.Class<Info>("ConfigV2.Agent")({
  model: Schema.String.pipe(Schema.optional),
  permissionMode: PermissionMode.pipe(Schema.optional),
  tools: ToolList.pipe(Schema.optional),
  disallowedTools: ToolList.pipe(Schema.optional),
  skills: Schema.Array(Schema.String).pipe(Schema.optional),
  mcpServers: Agent.McpServers.pipe(Schema.optional),
  variant: Schema.String.pipe(Schema.optional),
  request: ConfigProvider.Request.pipe(Schema.optional),
  system: Schema.String.pipe(Schema.optional),
  description: Schema.String.pipe(Schema.optional),
  mode: Schema.Literals(["subagent", "primary", "all"]).pipe(Schema.optional),
  hidden: Schema.Boolean.pipe(Schema.optional),
  color: Color.pipe(Schema.optional),
  steps: PositiveInt.pipe(Schema.optional),
  memory: Schema.Literals(["user", "project", "local"]).pipe(Schema.optional),
  background: Schema.Boolean.pipe(Schema.optional),
  isolation: Schema.Literal("worktree").pipe(Schema.optional),
  disabled: Schema.Boolean.pipe(Schema.optional),
  permissions: Permission.Ruleset.pipe(Schema.optional),
  hooks: ConfigHook.Info.pipe(Schema.optional),
}) {}
