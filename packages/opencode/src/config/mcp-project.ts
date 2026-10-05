export * as ConfigMcpProject from "./mcp-project"

import path from "node:path"
import { randomUUID } from "node:crypto"
import { Effect, Option, Schema } from "effect"
import { FSUtil } from "@opencode-ai/core/fs-util"
import { EffectFlock } from "@opencode-ai/core/util/effect-flock"
import { ConfigMCPV1 } from "@opencode-ai/core/v1/config/mcp"

const strings = Schema.Record(Schema.String, Schema.String)
const common = {
  timeout: Schema.optional(Schema.Number.check(Schema.isInt(), Schema.isGreaterThan(0))),
}
const server = Schema.Union([
  Schema.Struct({
    ...common,
    type: Schema.optional(Schema.Literal("stdio")),
    command: Schema.String.check(Schema.isMinLength(1)),
    args: Schema.optional(Schema.Array(Schema.String)),
    env: Schema.optional(strings),
  }),
  Schema.Struct({
    ...common,
    type: Schema.Literals(["http", "sse", "ws"]),
    url: Schema.String,
    headers: Schema.optional(strings),
    headersHelper: Schema.optional(Schema.String),
    oauth: Schema.optional(Schema.Union([ConfigMCPV1.OAuth, Schema.Literal(false)])),
  }),
])
const approval = Schema.Struct({
  enableAllProjectMcpServers: Schema.optional(Schema.Boolean),
  enabledMcpjsonServers: Schema.optional(Schema.Array(Schema.String)),
  disabledMcpjsonServers: Schema.optional(Schema.Array(Schema.String)),
})
export const ProjectInfo = Schema.Struct({
  pending: Schema.Array(Schema.Struct({ name: Schema.String, configPath: Schema.String })),
  errors: Schema.Array(Schema.Struct({ path: Schema.String, message: Schema.String })),
})
export type ProjectInfo = typeof ProjectInfo.Type
export type Settings = typeof approval.Type
export type Choice = "yes" | "yes_all" | "no"

// Claude services/mcp/config.ts: getMcpConfigsByScope('project') walks parents
// root-first and replaces same-name definitions with the nearest .mcp.json.
export const load = Effect.fn("ConfigMcpProject.load")(function* (directory: string) {
  const fs = yield* FSUtil.Service
  const files = yield* fs.up({ targets: [".mcp.json"], start: directory }).pipe(Effect.orDie)
  const mcp = Object.create(null) as Record<string, ConfigMCPV1.Info>
  const origins = Object.create(null) as Record<string, string>
  const errors: Array<{ path: string; message: string }> = []
  for (const file of files.toReversed()) {
    const text = yield* fs.readFileString(file).pipe(Effect.catch(() => Effect.succeed(undefined)))
    const json = text === undefined ? Option.none() : Schema.decodeUnknownOption(Schema.UnknownFromJsonString)(text)
    const parsed = Option.isSome(json)
      ? Schema.decodeUnknownOption(Schema.Struct({ mcpServers: Schema.Record(Schema.String, server) }))(json.value)
      : Option.none()
    if (Option.isNone(parsed)) {
      errors.push({ path: file, message: text === undefined ? "Unable to read MCP configuration" : "Invalid .mcp.json: expected a valid mcpServers object with stdio, http, sse or ws servers" })
      continue
    }
    Object.entries(parsed.value.mcpServers).forEach(([name, config]) => {
      const missing = new Set<string>()
      // Claude envExpansion.ts semantics, preserving the entire default after :-.
      const expand = (value: string) => value.replace(/\$\{([^}]+)\}/g, (match, expression: string) => {
        const separator = expression.indexOf(":-")
        const variable = separator < 0 ? expression : expression.slice(0, separator)
        const fallback = separator < 0 ? undefined : expression.slice(separator + 2)
        const resolved = process.env[variable] ?? fallback
        if (resolved !== undefined) return resolved
        missing.add(variable)
        return match
      })
      const fields = (values: Readonly<Record<string, string>> | undefined) => values
        ? Object.fromEntries(Object.entries(values).map(([key, value]) => [key, expand(value)])) : undefined
      const mapped: ConfigMCPV1.Info = "command" in config ? {
        type: "local",
        command: [expand(config.command), ...(config.args ?? []).map(expand)],
        environment: fields(config.env),
        timeout: config.timeout,
      } : {
        type: config.type === "ws" ? "websocket" : "remote",
        ...(config.type === "ws" ? {} : { transport: config.type }),
        url: expand(config.url),
        headers: fields(config.headers),
        headersHelper: config.headersHelper,
        ...(config.type === "ws" ? {} : { oauth: config.oauth }),
        timeout: config.timeout,
      }
      // Never launch a partially expanded command or send literal missing credentials.
      // Still replace the ancestor definition so invalid overrides cannot start it.
      mcp[name] = missing.size ? { ...mapped, enabled: false } : mapped
      origins[name] = file
      if (missing.size) errors.push({ path: file, message: `${name}: Missing environment variables: ${[...missing].join(", ")}` })
    })
  }
  return { mcp, origins, errors }
})

export const settings = Effect.fn("ConfigMcpProject.settings")(function* (directory: string) {
  const fs = yield* FSUtil.Service
  const file = path.join(directory, ".stodex", "settings.local.json")
  const text = yield* fs.readFileString(file).pipe(
    Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed("{}")),
    Effect.orDie,
  )
  const json = Schema.decodeUnknownOption(Schema.UnknownFromJsonString)(text)
  const decoded = Option.isSome(json) ? Schema.decodeUnknownOption(approval)(json.value) : Option.none()
  if (Option.isNone(decoded)) return yield* Effect.die(new Error(`Invalid MCP approval settings: ${file}`))
  return decoded.value
})

// Claude getProjectMcpServerStatus: explicit rejection wins over allow-all.
export function status(name: string, config: { enabled?: boolean }, settings: Settings) {
  const normalize = (value: string) => value.replace(/[^a-zA-Z0-9_-]/g, "_")
  const matches = (value: string) => normalize(value) === normalize(name)
  if (config.enabled === false || settings.disabledMcpjsonServers?.some(matches)) return "rejected"
  if (config.enabled === true || settings.enableAllProjectMcpServers || settings.enabledMcpjsonServers?.some(matches)) return "approved"
  return "pending"
}

// Adapt Claude's localSettings writes to Stodex, preserving other settings and
// serializing read-modify-write so simultaneous server choices cannot be lost.
export const save = Effect.fn("ConfigMcpProject.save")(function* (directory: string, name: string, choice: Choice) {
  const fs = yield* FSUtil.Service
  const flock = yield* EffectFlock.Service
  const file = path.join(directory, ".stodex", "settings.local.json")
  yield* flock.withLock(Effect.gen(function* () {
    const text = yield* fs.readFileString(file).pipe(
      Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed("{}")), Effect.orDie,
    )
    const json = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)))(text)
    if (Option.isNone(json)) return yield* Effect.die(new Error(`Invalid MCP approval settings: ${file}`))
    const current = Schema.decodeUnknownOption(approval)(json.value)
    if (Option.isNone(current)) return yield* Effect.die(new Error(`Invalid MCP approval settings: ${file}`))
    const next = {
      ...json.value,
      enabledMcpjsonServers: [...new Set([...(current.value.enabledMcpjsonServers ?? []).filter((value) => value !== name), ...(choice === "no" ? [] : [name])])],
      disabledMcpjsonServers: [...new Set([...(current.value.disabledMcpjsonServers ?? []).filter((value) => value !== name), ...(choice === "no" ? [name] : [])])],
      ...(choice === "yes_all" ? { enableAllProjectMcpServers: true } : {}),
    }
    const temporary = `${file}.${randomUUID()}.tmp`
    yield* Effect.acquireUseRelease(
      fs.writeWithDirs(temporary, JSON.stringify(next, null, 2)).pipe(Effect.orDie),
      () => fs.rename(temporary, file).pipe(Effect.orDie),
      () => fs.remove(temporary).pipe(Effect.ignore),
    )
  }), `mcp-project-settings:${path.resolve(directory).toLowerCase()}`).pipe(Effect.orDie)
})
