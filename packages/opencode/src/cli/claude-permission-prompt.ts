import z from "zod/v4"
import { ClaudePermissionUpdate } from "@opencode-ai/core/permission/claude-update"
import type { PermissionV1 } from "@opencode-ai/core/v1/permission"

const destination = z.enum(["userSettings", "projectSettings", "localSettings", "session", "cliArg"])
const behavior = z.enum(["allow", "deny", "ask"])
const rule = z.object({ toolName: z.string(), ruleContent: z.string().optional() })
const update = z.discriminatedUnion("type", [
  z.object({ type: z.literal("addRules"), rules: z.array(rule), behavior, destination }),
  z.object({ type: z.literal("replaceRules"), rules: z.array(rule), behavior, destination }),
  z.object({ type: z.literal("removeRules"), rules: z.array(rule), behavior, destination }),
  z.object({
    type: z.literal("setMode"),
    mode: z.enum(["acceptEdits", "bypassPermissions", "default", "dontAsk", "plan"]),
    destination,
  }),
  z.object({ type: z.literal("addDirectories"), directories: z.array(z.string()), destination }),
  z.object({ type: z.literal("removeDirectories"), directories: z.array(z.string()), destination }),
])
const classification = z.enum(["user_temporary", "user_permanent", "user_reject"]).optional().catch(undefined)

export const Output = z.union([
  z.object({
    behavior: z.literal("allow"),
    updatedInput: z.record(z.string(), z.unknown()),
    updatedPermissions: z.array(update).optional().catch(undefined),
    toolUseID: z.string().optional(),
    decisionClassification: classification,
  }),
  z.object({
    behavior: z.literal("deny"),
    message: z.string(),
    interrupt: z.boolean().optional(),
    toolUseID: z.string().optional(),
    decisionClassification: classification,
  }),
])

export type PermissionUpdate = z.infer<typeof update>
export type PermissionMode = ClaudePermissionUpdate.Mode
export type PermissionDestination = ClaudePermissionUpdate.Destination
export type PermissionSettings = ClaudePermissionUpdate.Settings

export function resolveClaudeToolName(name: string, available: string[]) {
  return ClaudePermissionUpdate.resolveToolName(name, available)
}

export function claudePermissionModeRules(mode: PermissionMode | undefined) {
  return ClaudePermissionUpdate.modeRules(mode)
}

export function permissionSettingsRules(settings: PermissionSettings, available: string[]): PermissionV1.Ruleset {
  return ClaudePermissionUpdate.settingsRules(settings, available)
}

export function permissionRulesSettings(
  rules: PermissionV1.Ruleset,
  permissionMode?: PermissionMode,
): PermissionSettings {
  return ClaudePermissionUpdate.rulesSettings(rules, permissionMode)
}

export function applyClaudePermissionUpdateToSettings(
  settings: PermissionSettings,
  permissionUpdate: PermissionUpdate,
  available: string[],
): PermissionSettings {
  return ClaudePermissionUpdate.apply(settings, permissionUpdate, available)
}

export function parseClaudePermissionPromptResult(text: string) {
  return Output.parse(JSON.parse(text) as unknown)
}
