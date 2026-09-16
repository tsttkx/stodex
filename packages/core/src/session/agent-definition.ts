export * as AgentDefinition from "./agent-definition"

import { AgentV2 } from "../agent"
import type { Permission } from "@opencode-ai/schema/permission"
import { PermissionModeRules } from "@opencode-ai/schema/permission-mode"
import { ClaudePermissionUpdate } from "../permission/claude-update"
import { ToolRegistry } from "../tool/registry"
import { Wildcard } from "../util/wildcard"

/** Definition tool lists constrain capabilities; they never grant permission. */
export function tools(
  materialization: ToolRegistry.Materialization,
  definition: AgentV2.Info | undefined,
  teammate = false,
) {
  if (!definition?.tools && !definition?.disallowedTools) return materialization
  const available = materialization.definitions.map((tool) => tool.name)
  const matches = (name: string, pattern: string) => {
    const requested = ClaudePermissionUpdate.resolveToolName(pattern.replace(/\(.*\)$/, ""), available)
    return [name, ...(materialization.aliases?.get(name) ?? [])].some(
      (alias) =>
        Wildcard.match(alias, requested) ||
        (requested.startsWith("mcp__") && !requested.slice(5).includes("__") && alias.startsWith(`${requested}__`)),
    )
  }
  return ToolRegistry.without(
    materialization,
    new Set(
      available.filter(
        (name) =>
          (definition.tools !== undefined &&
            !definition.tools.some((pattern) => matches(name, pattern)) &&
            !(
              teammate &&
              ["SendMessage", "TaskCreate", "TaskGet", "TaskList", "TaskUpdate", "ExitPlanMode"].includes(name)
            )) ||
          definition.disallowedTools?.some((pattern) => matches(name, pattern)),
      ),
    ),
  )
}

/** Change generated mode rules while preserving inherited explicit restrictions. */
export function permissionRules(input: {
  parent?: string
  definition?: AgentV2.Info
  teammate?: boolean
  fork?: boolean
  permissions: Permission.Ruleset
}) {
  const parent = input.parent === "manual" ? "default" : input.parent
  const mode = AgentV2.subagentPermissionMode({
    parent,
    ...(input.fork ? {} : { definition: input.definition, teammate: input.teammate }),
  })
  if (mode === parent || mode === undefined) return { mode, permissions: input.permissions }
  const generated: Permission.Ruleset =
    mode === "auto" || mode === "acceptEdits" || mode === "default"
      ? PermissionModeRules.autoRules.map((rule) =>
          rule.action === "edit" && mode === "default" ? { ...rule, effect: "ask" } : rule,
        )
      : ClaudePermissionUpdate.modeRules(mode).map((rule) => ({
          action: rule.permission,
          resource: rule.pattern,
          effect: rule.action,
          origin: "mode",
        }))
  const explicit = input.permissions.filter((rule) => rule.origin !== "mode")
  return { mode, permissions: mode === "plan" ? [...explicit, ...generated] : [...generated, ...explicit] }
}

export function allowsChild(definition: AgentV2.Info | undefined, child: string) {
  const references = (entries: readonly string[] | undefined) =>
    entries?.flatMap((entry) => {
      const match = /^(?:Agent|Task|task)(?:\((.*)\))?$/.exec(entry)
      return match ? (match[1] === undefined ? ["*"] : match[1].split(",").map((name) => name.trim())) : []
    })
  const allowed = references(definition?.tools)
  const denied = references(definition?.disallowedTools)
  return (
    (allowed === undefined || allowed.some((name) => Wildcard.match(child, name))) &&
    !denied?.some((name) => Wildcard.match(child, name))
  )
}
