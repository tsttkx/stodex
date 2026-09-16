export * as CrossSessionPolicy from "./cross-session-policy"

import path from "node:path"
import { parse, type ParseError } from "jsonc-parser"
import { Effect } from "effect"
import { Config } from "../config"
import { ConfigDirectory } from "../config/directory"
import { FSUtil } from "../fs-util"
import { Global } from "../global"
import { Location } from "../location"
import type { SessionSchema } from "./schema"

export type Inbound = "accept" | "hold" | "refuse"
export type PermissionClass = "prompting" | "bypass" | "unknown"
export type Source = {
  readonly scope: "managed" | "flag" | "user" | "project"
  readonly inbound?: unknown
  readonly expiry?: unknown
}

export function resolve(sources: readonly Source[]) {
  const levels = { accept: 0, hold: 1, refuse: 2 }
  const valid = (value: unknown): value is Inbound => value === "accept" || value === "hold" || value === "refuse"
  const trusted = ["managed", "flag", "user"].flatMap((scope) => {
    const source = sources.findLast((item) => item.scope === scope && item.inbound !== undefined)
    return source
      ? [valid(source.inbound) ? source.inbound : scope === "managed" ? ("refuse" as const) : ("hold" as const)]
      : []
  })[0]
  const restrictions = sources.flatMap((source): Inbound[] => {
    if (source.inbound === undefined) return []
    if (!valid(source.inbound)) return [source.scope === "managed" ? "refuse" : "hold"]
    return source.scope === "project" && source.inbound !== "accept" ? [source.inbound] : []
  })
  const inbound = restrictions.reduce<Inbound | undefined>(
    (current, value) => (current === undefined || levels[value] > levels[current] ? value : current),
    trusted,
  )
  const expiry = ["managed", "flag", "user"].flatMap((scope) => {
    const source = sources.findLast((item) => item.scope === scope && item.expiry !== undefined)
    return source ? [source.expiry] : []
  })[0]
  return {
    inbound,
    expiry: expiry === "never" ? null : expiry === "60s" ? 60_000 : expiry === "10m" ? 600_000 : 300_000,
  }
}

export function permissionClass(session: SessionSchema.Info): PermissionClass {
  const mode = session.metadata?.permissionMode
  if (mode === "bypassPermissions") return "bypass"
  // Core has no verified "bypass available in Plan" capability. Unknown must not authorize delivery.
  if (mode === "plan") return "unknown"
  return "prompting"
}

export function decide(input: {
  readonly inbound?: Inbound
  readonly sender: PermissionClass
  readonly receiver: PermissionClass
}) {
  return input.inbound ?? (input.sender !== "unknown" && input.sender === input.receiver ? "accept" : "hold")
}

/** Read only messaging controls afresh; other Location config keeps its existing lifecycle. */
export const settings = Effect.gen(function* () {
  const config = yield* Config.Service
  const fs = yield* FSUtil.Service
  const global = yield* Global.Service
  const location = yield* Location.Service
  const entries = (yield* config.entries()).filter((entry): entry is Config.Document => entry.type === "document")
  const flag = process.env.STODEX_CLAUDE_FLAG_SETTINGS
  const enabled = process.env.STODEX_CLAUDE_SETTING_SOURCES
  const sourceEnabled = (name: string) => enabled === undefined || enabled.includes(`"${name}"`)
  const files = [
    ...new Set([
      ...entries.flatMap((entry) => (entry.path ? [entry.path] : [])),
      ...(sourceEnabled("userSettings")
        ? [path.join(global.config, "stodex.json"), path.join(global.config, "stodex.jsonc")]
        : []),
      ...(sourceEnabled("projectSettings")
        ? [path.join(location.directory, "stodex.json"), path.join(location.directory, "stodex.jsonc")]
        : []),
      ...(sourceEnabled("localSettings")
        ? [
            path.join(location.directory, ConfigDirectory.primary, "stodex.json"),
            path.join(location.directory, ConfigDirectory.primary, "stodex.jsonc"),
          ]
        : []),
      ...(flag ? [flag] : []),
    ]),
  ]
  const sources = yield* Effect.forEach(files, (file) =>
    Effect.gen(function* () {
      const text = yield* fs.readFileStringSafe(file).pipe(Effect.orDie)
      const errors: ParseError[] = []
      const raw: unknown = text === undefined ? undefined : parse(text, errors, { allowTrailingComma: true })
      const record = typeof raw === "object" && raw !== null ? raw : undefined
      return {
        scope:
          flag && path.resolve(file) === path.resolve(flag)
            ? ("flag" as const)
            : FSUtil.contains(global.config, file)
              ? ("user" as const)
              : ("project" as const),
        inbound: errors.length ? "hold" : record ? Reflect.get(record, "crossSessionInbound") : undefined,
        expiry: record ? Reflect.get(record, "dialogExpiry") : undefined,
      }
    }),
  )
  return resolve([
    ...entries
      .filter((entry) => !entry.path)
      .map((entry) => ({
        scope: "user" as const,
        inbound: entry.info.crossSessionInbound,
        expiry: entry.info.dialogExpiry,
      })),
    ...sources,
  ])
})
