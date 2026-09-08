export * as AgentListing from "./agent-listing"

import { Message, type ToolDefinition } from "@opencode-ai/llm"
import type { Permission } from "@opencode-ai/schema/permission"
import type { AgentV2 } from "../../agent"
import { PermissionV2 } from "../../permission"

export const AGENT_TOOL_NAME = "task"

export type Delta = {
  readonly addedTypes: readonly string[]
  readonly addedLines: readonly string[]
  readonly removedTypes: readonly string[]
  readonly isInitial: boolean
  readonly showConcurrencyNote: boolean
}

const truthy = (value: string | undefined) =>
  value !== undefined && ["1", "true", "yes", "on"].includes(value.toLowerCase())

const definedFalsy = (value: string | undefined) =>
  value !== undefined && ["", "0", "false", "no", "off"].includes(value.toLowerCase())

export const enabled = () => {
  if (truthy(process.env.CLAUDE_CODE_AGENT_LIST_IN_MESSAGES)) return true
  if (definedFalsy(process.env.CLAUDE_CODE_AGENT_LIST_IN_MESSAGES)) return false
  return false
}

const toolRestrictions = (rules: Permission.Ruleset) => {
  const allowed = rules
    .filter((rule) => rule.effect === "allow" && rule.action !== "*" && rule.resource === "*")
    .map((rule) => rule.action)
  const denied = rules
    .filter((rule) => rule.effect === "deny" && rule.action !== "*" && rule.resource === "*")
    .map((rule) => rule.action)
  return { allowed: [...new Set(allowed)], denied: [...new Set(denied)] }
}

export const formatAgentLine = (agent: AgentV2.Info) => {
  const restrictions = toolRestrictions(agent.permissions)
  const tools =
    restrictions.allowed.length > 0 && restrictions.denied.length > 0
      ? restrictions.allowed.filter((tool) => !restrictions.denied.includes(tool)).join(", ") || "None"
      : restrictions.allowed.length > 0
        ? restrictions.allowed.join(", ")
        : restrictions.denied.length > 0
          ? `All tools except ${restrictions.denied.join(", ")}`
          : "All tools"
  return `- ${agent.id}: ${agent.description ?? ""} (Tools: ${tools})`
}

const announcedTypes = (messages: readonly Message[]) => {
  const announced = new Set<string>()
  for (const message of messages) {
    const value = message.metadata?.agentListingDelta
    if (typeof value !== "object" || value === null || Array.isArray(value)) continue
    if ("addedTypes" in value && Array.isArray(value.addedTypes))
      value.addedTypes
        .filter((name): name is string => typeof name === "string")
        .forEach((name) => announced.add(name))
    if ("removedTypes" in value && Array.isArray(value.removedTypes))
      value.removedTypes
        .filter((name): name is string => typeof name === "string")
        .forEach((name) => announced.delete(name))
  }
  return announced
}

export const prepare = (input: {
  readonly agents: readonly AgentV2.Info[]
  readonly tools: readonly ToolDefinition[]
  readonly permissions: Permission.Ruleset
  readonly messages: readonly Message[]
}): { readonly delta: Delta; readonly message: string } | undefined => {
  if (!enabled()) return
  if (!input.tools.some((tool) => tool.name === AGENT_TOOL_NAME)) return
  const filtered = input.agents.filter(
    (agent) =>
      !agent.hidden &&
      agent.mode !== "primary" &&
      PermissionV2.evaluate(AGENT_TOOL_NAME, agent.id, input.permissions).effect !== "deny",
  )
  const announced = announcedTypes(input.messages)
  const currentTypes = new Set<string>(filtered.map((agent) => agent.id))
  const added = filtered.filter((agent) => !announced.has(agent.id)).toSorted((a, b) => a.id.localeCompare(b.id))
  const removed = [...announced].filter((name) => !currentTypes.has(name)).toSorted()
  if (added.length === 0 && removed.length === 0) return
  const delta = {
    addedTypes: added.map((agent) => agent.id),
    addedLines: added.map(formatAgentLine),
    removedTypes: removed,
    isInitial: announced.size === 0,
    showConcurrencyNote: true,
  }
  const parts = [
    delta.addedLines.length > 0
      ? `${delta.isInitial ? "Available agent types for the Agent tool:" : "New agent types are now available for the Agent tool:"}\n${delta.addedLines.join("\n")}`
      : "",
    delta.removedTypes.length > 0
      ? `The following agent types are no longer available:\n${delta.removedTypes.map((name) => `- ${name}`).join("\n")}`
      : "",
    delta.isInitial && delta.showConcurrencyNote
      ? "Launch multiple agents concurrently whenever possible, to maximize performance; to do that, use a single message with multiple tool uses."
      : "",
  ].filter(Boolean)
  return { delta, message: `<system-reminder>\n${parts.join("\n\n")}\n</system-reminder>` }
}
