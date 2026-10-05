export * as ClaudePermissionUpdate from "./claude-update"

import path from "node:path"
import { Schema } from "effect"
import type { PermissionV1 } from "../v1/permission"

export const Behavior = Schema.Literals(["allow", "deny", "ask"])
export type Behavior = typeof Behavior.Type
export const Destination = Schema.Literals(["userSettings", "projectSettings", "localSettings", "session", "cliArg"])
export type Destination = typeof Destination.Type
export const Mode = Schema.Literals(["acceptEdits", "bypassPermissions", "default", "dontAsk", "plan"])
export type Mode = typeof Mode.Type
export const RuleValue = Schema.Struct({
  toolName: Schema.String,
  ruleContent: Schema.String.pipe(Schema.optional),
})
export type RuleValue = typeof RuleValue.Type
export const Update = Schema.Union([
  Schema.Struct({
    type: Schema.Literals(["addRules", "replaceRules", "removeRules"]),
    rules: Schema.Array(RuleValue),
    behavior: Behavior,
    destination: Destination,
  }),
  Schema.Struct({ type: Schema.Literal("setMode"), mode: Mode, destination: Destination }),
  Schema.Struct({
    type: Schema.Literals(["addDirectories", "removeDirectories"]),
    directories: Schema.Array(Schema.String),
    destination: Destination,
  }),
])
export type Update = typeof Update.Type

export type Settings = {
  readonly permission: unknown
  readonly permissionMode?: Mode
}

export function resolveToolName(name: string, available: readonly string[]) {
  const aliases: Record<string, string> = {
    Agent: "Task",
    AskUserQuestion: "question",
    Bash: "bash",
    Edit: "edit",
    ExitPlanMode: "plan_exit",
    Glob: "glob",
    Grep: "grep",
    KillShell: "TaskStop",
    Read: "read",
    Skill: "skill",
    TodoWrite: "todowrite",
    WebFetch: "webfetch",
    WebSearch: "websearch",
    Write: "write",
  }
  const canonical = Object.hasOwn(aliases, name) ? aliases[name]! : name
  return (
    available.find((tool) => tool === canonical) ??
    available.find((tool) => tool.toLowerCase() === canonical.toLowerCase()) ??
    canonical
  )
}

export function modeRules(mode: Mode | undefined): PermissionV1.Ruleset {
  if (!mode || mode === "default") return []
  if (mode === "acceptEdits") return [{ permission: "edit", action: "allow", pattern: "*" }]
  if (mode === "plan") {
    return [
      { permission: "edit", action: "deny", pattern: "*" },
      { permission: "bash", action: "deny", pattern: "*" },
    ]
  }
  if (mode === "dontAsk") return [{ permission: "*", action: "deny", pattern: "*" }]
  return [{ permission: "*", action: "allow", pattern: "*" }]
}

export function settingsRules(settings: Settings, available: readonly string[]): PermissionV1.Ruleset {
  return [
    ...modeRules(settings.permissionMode),
    ...Object.entries(permissionConfig(settings.permission)).flatMap(([permission, value]) =>
      Object.entries(value).map(([pattern, action]) => ({ permission, pattern, action })),
    ),
  ]
}

export function rulesSettings(rules: PermissionV1.Ruleset, permissionMode?: Mode): Settings {
  return {
    permission: rules.reduce<Record<string, Record<string, Behavior>>>((result, rule) => {
      Object.defineProperty(result, rule.permission, {
        value: {
          ...(Object.hasOwn(result, rule.permission) ? result[rule.permission] : {}),
          [rule.pattern]: rule.action,
        },
        enumerable: true,
        configurable: true,
        writable: true,
      })
      return result
    }, {}),
    ...(permissionMode ? { permissionMode } : {}),
  }
}

export function apply(settings: Settings, update: Update, available: readonly string[]): Settings {
  if (update.type === "setMode") return { ...settings, permissionMode: update.mode }

  const current = settingsRules({ permission: settings.permission }, available)
  const changed =
    "directories" in update
      ? update.directories.map((directory) => ({
          permission: "external_directory",
          pattern: path.join(directory, "*"),
          action: "allow" as const,
        }))
      : update.rules.flatMap((rule) => claudeRule(rule, update.behavior, available))
  const keys = new Set(changed.map(ruleKey))
  const next =
    update.type === "addRules" || update.type === "addDirectories"
      ? [...current.filter((rule) => !keys.has(ruleKey(rule))), ...changed]
      : update.type === "replaceRules"
        ? [...current.filter((rule) => rule.action !== update.behavior), ...changed]
        : current.filter(
            (rule) => !keys.has(ruleKey(rule)) || ("behavior" in update && rule.action !== update.behavior),
          )
  return {
    permission: next.reduce<Record<string, Record<string, Behavior>>>((result, rule) => {
      Object.defineProperty(result, rule.permission, {
        value: {
          ...(Object.hasOwn(result, rule.permission) ? result[rule.permission] : {}),
          [rule.pattern]: rule.action,
        },
        enumerable: true,
        configurable: true,
        writable: true,
      })
      return result
    }, {}),
    ...(settings.permissionMode ? { permissionMode: settings.permissionMode } : {}),
  }
}

function permissionConfig(input: unknown): Record<string, Record<string, Behavior>> {
  if (input === "allow" || input === "ask" || input === "deny") return { "*": { "*": input } }
  if (!input || typeof input !== "object" || Array.isArray(input)) return {}
  return Object.fromEntries(
    Object.entries(input).flatMap(([permission, value]) => {
      if (value === "allow" || value === "ask" || value === "deny") return [[permission, { "*": value }]]
      if (!value || typeof value !== "object" || Array.isArray(value)) return []
      return [
        [
          permission,
          Object.fromEntries(
            Object.entries(value).filter(
              (entry): entry is [string, Behavior] => entry[1] === "allow" || entry[1] === "ask" || entry[1] === "deny",
            ),
          ),
        ],
      ]
    }),
  )
}

function claudeRule(rule: RuleValue, action: Behavior, available: readonly string[]): PermissionV1.Ruleset {
  const permission = resolveToolName(rule.toolName, available)
  if (rule.ruleContent === undefined) return [{ permission, pattern: "*", action }]
  if (!rule.ruleContent.endsWith(":*")) return [{ permission, pattern: rule.ruleContent, action }]
  const prefix = rule.ruleContent.slice(0, -2)
  return [
    { permission, pattern: prefix, action },
    { permission, pattern: `${prefix} *`, action },
  ]
}

function ruleKey(rule: PermissionV1.Rule) {
  return `${rule.permission}\u0000${rule.pattern}`
}
