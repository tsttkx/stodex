export * as MCPInstructionsDelta from "./mcp-instructions-delta"

import { Message } from "@opencode-ai/llm"
import type { MCPInstructions } from "../../mcp-instructions"

export type Delta = {
  readonly addedNames: readonly string[]
  readonly addedBlocks: readonly string[]
  readonly removedNames: readonly string[]
}

const truthy = (value: string | undefined) =>
  value !== undefined && ["1", "true", "yes", "on"].includes(value.toLowerCase().trim())

const definedFalsy = (value: string | undefined) =>
  value !== undefined && ["0", "false", "no", "off"].includes(value.toLowerCase().trim())

export const enabled = () => {
  if (truthy(process.env.CLAUDE_CODE_MCP_INSTR_DELTA)) return true
  if (definedFalsy(process.env.CLAUDE_CODE_MCP_INSTR_DELTA)) return false
  return process.env.USER_TYPE === "ant"
}

const announcedNames = (messages: readonly Message[]) => {
  const announced = new Set<string>()
  for (const message of messages) {
    const value = message.metadata?.mcpInstructionsDelta
    if (typeof value !== "object" || value === null || Array.isArray(value)) continue
    if ("addedNames" in value && Array.isArray(value.addedNames))
      value.addedNames
        .filter((name): name is string => typeof name === "string")
        .forEach((name) => announced.add(name))
    if ("removedNames" in value && Array.isArray(value.removedNames))
      value.removedNames
        .filter((name): name is string => typeof name === "string")
        .forEach((name) => announced.delete(name))
  }
  return announced
}

export const prepare = (input: {
  readonly servers: readonly MCPInstructions.Server[]
  readonly messages: readonly Message[]
}): { readonly delta: Delta; readonly message: string } | undefined => {
  if (!enabled()) return
  const announced = announcedNames(input.messages)
  const connectedNames = new Set(input.servers.map((server) => server.name))
  const blocks = new Map<string, string>()
  input.servers
    .filter((server): server is MCPInstructions.Server & { readonly instructions: string } => !!server.instructions)
    .forEach((server) => blocks.set(server.name, `## ${server.name}\n${server.instructions}`))
  const added = [...blocks]
    .filter(([name]) => !announced.has(name))
    .map(([name, block]) => ({ name, block }))
    .toSorted((a, b) => a.name.localeCompare(b.name))
  const removedNames = [...announced].filter((name) => !connectedNames.has(name)).toSorted()
  if (added.length === 0 && removedNames.length === 0) return
  const delta = {
    addedNames: added.map((server) => server.name),
    addedBlocks: added.map((server) => server.block),
    removedNames,
  }
  const parts = [
    delta.addedBlocks.length > 0
      ? `# MCP Server Instructions\n\nThe following MCP servers have provided instructions for how to use their tools and resources:\n\n${delta.addedBlocks.join("\n\n")}`
      : "",
    delta.removedNames.length > 0
      ? `The following MCP servers have disconnected. Their instructions above no longer apply:\n${delta.removedNames.join("\n")}`
      : "",
  ].filter(Boolean)
  return { delta, message: `<system-reminder>\n${parts.join("\n\n")}\n</system-reminder>` }
}
