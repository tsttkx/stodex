import type { PermissionRuleset } from "@opencode-ai/sdk/v2"
import { PAUSE_ICON } from "../src-claude/constants/figures.js"

export type PermissionMode = "default" | "acceptEdits" | "plan" | "auto" | "bypassPermissions" | "dontAsk"
export type InteractivePermissionMode = Exclude<PermissionMode, "bypassPermissions" | "dontAsk">

export const permissionModes: Record<
  InteractivePermissionMode,
  {
    title: string
    symbol: string
    color?: "autoAccept" | "planMode" | "warning" | "error"
  }
> = {
  default: { title: "Manual mode", symbol: PAUSE_ICON },
  acceptEdits: { title: "Accept edits", symbol: "⏵⏵", color: "autoAccept" },
  plan: { title: "Plan Mode", symbol: PAUSE_ICON, color: "planMode" },
  auto: { title: "Auto mode", symbol: "⏵⏵", color: "warning" },
}

export const permissionModeDisplay: Record<
  PermissionMode,
  {
    title: string
    symbol: string
    color?: "autoAccept" | "planMode" | "warning" | "error"
  }
> = {
  ...permissionModes,
  bypassPermissions: { title: "Bypass Permissions", symbol: "⏵⏵", color: "error" },
  dontAsk: { title: "Don't Ask", symbol: "⏵⏵", color: "error" },
}

export function nextPermissionMode(mode: PermissionMode): PermissionMode {
  if (mode === "default") return "acceptEdits"
  if (mode === "acceptEdits") return "plan"
  if (mode === "plan") return "auto"
  return "default"
}

export function permissionModeRules(mode: PermissionMode, hasPlanAgent = true): PermissionRuleset {
  if (mode === "default") {
    return [
      { permission: "edit", pattern: "*", action: "ask" },
      { permission: "bash", pattern: "*", action: "ask" },
      { permission: "external_directory", pattern: "*", action: "ask" },
      { permission: "workflow.start", pattern: "*", action: "ask" },
    ]
  }
  if (mode === "acceptEdits") {
    return [
      { permission: "edit", pattern: "*", action: "allow" },
      { permission: "bash", pattern: "*", action: "ask" },
      { permission: "external_directory", pattern: "*", action: "ask" },
      { permission: "workflow.start", pattern: "*", action: "ask" },
    ]
  }
  if (mode === "plan") {
    return [
      { permission: "bash", pattern: "*", action: "deny" },
      { permission: "external_directory", pattern: "*", action: "deny" },
      { permission: "coordinator_execution", pattern: "*", action: "deny" },
      { permission: "coordinator_graph", pattern: "*", action: "deny" },
      { permission: "coordinator_tick", pattern: "*", action: "deny" },
      { permission: "coordinator_control", pattern: "*", action: "deny" },
      { permission: "coordinator_operations", pattern: "*", action: "deny" },
      { permission: "workflow.start", pattern: "*", action: "deny" },
      ...(hasPlanAgent ? [] : [{ permission: "edit", pattern: "*", action: "deny" as const }]),
    ]
  }
  if (mode === "dontAsk") return [{ permission: "*", pattern: "*", action: "deny" }]
  if (mode === "bypassPermissions") return [{ permission: "*", pattern: "*", action: "allow" }]
  // The backend applies CCB's classifier to these ask rules when the session
  // metadata identifies Auto Mode.
  return [
    { permission: "edit", pattern: "*", action: "allow" },
    { permission: "bash", pattern: "*", action: "ask" },
    { permission: "external_directory", pattern: "*", action: "ask" },
    { permission: "workflow.start", pattern: "*", action: "ask" },
  ]
}

export function withPermissionModeRules(
  base: PermissionRuleset,
  mode: PermissionMode,
  hasPlanAgent = true,
): PermissionRuleset {
  if (mode === "plan") return permissionModeRules(mode, hasPlanAgent)
  return [...stripPermissionModeRules(base), ...permissionModeRules(mode, hasPlanAgent)]
}

function stripPermissionModeRules(base: PermissionRuleset): PermissionRuleset {
  const blocks = [
    permissionModeRules("plan", false),
    permissionModeRules("plan"),
    permissionModeRules("default"),
    permissionModeRules("acceptEdits"),
    permissionModeRules("auto"),
    permissionModeRules("bypassPermissions"),
    permissionModeRules("dontAsk"),
  ]
  const result: PermissionRuleset = []
  for (let index = 0; index < base.length; ) {
    const block = blocks.find((candidate) =>
      candidate.every((rule, offset) => {
        const existing = base[index + offset]
        return (
          existing?.permission === rule.permission &&
          existing.pattern === rule.pattern &&
          existing.action === rule.action
        )
      }),
    )
    if (block) {
      index += block.length
      continue
    }
    result.push(base[index]!)
    index++
  }
  return result
}
