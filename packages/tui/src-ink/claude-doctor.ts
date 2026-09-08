import type { ContextData } from "./context/types"

export type DoctorDiagnostic = {
  installationType: string
  version: string
  installationPath: string
  invokedBinary: string
  configInstallMethod: string
  packageManager?: string
  ripgrepStatus: {
    working: boolean
    mode: "system" | "builtin"
    systemPath: string | null
  }
  multipleInstallations: Array<{ type: string; path: string }>
  warnings: Array<{ issue: string; fix: string }>
  environmentVariables: Array<{ name: string; status: "capped" | "error"; message: string }>
  pluginErrors: string[]
  agentParseErrors: Array<{ path: string; error: string }>
}

export type DoctorPermissionSource = {
  source: "userSettings" | "projectSettings" | "localSettings"
  permission: unknown
}

export type DoctorWarning = {
  message: string
  details: string[]
}

export type DoctorContextWarnings = {
  memory: DoctorWarning | null
  agents: DoctorWarning | null
  mcp: DoctorWarning | null
}

const MAX_MEMORY_CHARACTER_COUNT = 40_000
const AGENT_DESCRIPTIONS_THRESHOLD = 15_000
const MCP_TOOLS_THRESHOLD = 25_000

export function analyzeDoctorContext(data: ContextData): DoctorContextWarnings {
  const largeMemoryFiles = data.memoryFiles
    .filter((file) => file.characters > MAX_MEMORY_CHARACTER_COUNT)
    .toSorted((left, right) => right.characters - left.characters)
  const agentTokens = data.agents.reduce((total, agent) => total + agent.tokens, 0)
  const mcpTokens = data.mcpTools.reduce((total, tool) => total + tool.tokens, 0)
  const mcpServers = new Map<string, { count: number; tokens: number }>()
  data.mcpTools.forEach((tool) => {
    const current = mcpServers.get(tool.serverName) ?? { count: 0, tokens: 0 }
    mcpServers.set(tool.serverName, { count: current.count + 1, tokens: current.tokens + tool.tokens })
  })
  const sortedMcpServers = Array.from(mcpServers)
    .toSorted((left, right) => right[1].tokens - left[1].tokens)
  const memory =
    largeMemoryFiles.length === 0
      ? null
      : {
          message:
            largeMemoryFiles.length === 1
              ? `Large memory file detected (${largeMemoryFiles[0]!.characters.toLocaleString()} chars > ${MAX_MEMORY_CHARACTER_COUNT.toLocaleString()})`
              : `${largeMemoryFiles.length} large memory files detected (each > ${MAX_MEMORY_CHARACTER_COUNT.toLocaleString()} chars)`,
          details: largeMemoryFiles.map((file) => `${file.path}: ${file.characters.toLocaleString()} chars`),
        }
  const agentDetails = data.agents
    .toSorted((left, right) => right.tokens - left.tokens)
    .slice(0, 5)
    .map((agent) => `${agent.agentType}: ~${agent.tokens.toLocaleString()} tokens`)
  if (data.agents.length > 5) agentDetails.push(`(${data.agents.length - 5} more custom agents)`)
  const agents =
    agentTokens <= AGENT_DESCRIPTIONS_THRESHOLD
      ? null
      : {
          message: `Large agent descriptions (~${agentTokens.toLocaleString()} tokens > ${AGENT_DESCRIPTIONS_THRESHOLD.toLocaleString()})`,
          details: agentDetails,
        }
  const mcpDetails = sortedMcpServers
    .slice(0, 5)
    .map(([name, info]) => `${name}: ${info.count} tools (~${info.tokens.toLocaleString()} tokens)`)
  if (sortedMcpServers.length > 5) mcpDetails.push(`(${sortedMcpServers.length - 5} more servers)`)
  const mcp =
    mcpTokens <= MCP_TOOLS_THRESHOLD
      ? null
      : {
          message: `Large MCP tools context (~${mcpTokens.toLocaleString()} tokens > ${MCP_TOOLS_THRESHOLD.toLocaleString()})`,
          details: mcpDetails,
        }
  return { memory, agents, mcp }
}

export function detectUnreachablePermissionRules(sources: DoctorPermissionSource[]): DoctorWarning | null {
  const rules = sources.flatMap((source) => permissionRules(source.permission, source.source))
  const unreachable = rules.flatMap((rule) => {
    if (rule.action !== "allow" || rule.pattern === "*") return []
    const shadow = rules.find(
      (candidate) =>
        candidate.permission === rule.permission &&
        candidate.pattern === "*" &&
        candidate.action === "deny",
    ) ?? rules.find(
      (candidate) =>
        candidate.permission === rule.permission &&
        candidate.pattern === "*" &&
        candidate.action === "ask",
    )
    if (!shadow) return []
    const shadowType = shadow.action === "deny" ? "Blocked" : "Shadowed"
    const source = sourceLabel(shadow.source)
    const allowSource = sourceLabel(rule.source)
    return [
      `${formatRule(rule)}: ${shadowType} by "${shadow.permission}" ${shadow.action} rule (from ${source})`,
      `  Fix: Remove the "${shadow.permission}" ${shadow.action} rule from ${source}, or remove the specific allow rule from ${allowSource}`,
    ]
  })
  if (unreachable.length === 0) return null
  const count = unreachable.length / 2
  return {
    message: `${count} unreachable permission rule${count === 1 ? "" : "s"} detected`,
    details: unreachable,
  }
}

type PermissionRule = {
  permission: string
  pattern: string
  action: "allow" | "ask" | "deny"
  source: DoctorPermissionSource["source"]
}

function permissionRules(input: unknown, source: PermissionRule["source"]): PermissionRule[] {
  if (!input || typeof input !== "object" || Array.isArray(input)) return []
  return Object.entries(input).flatMap(([permission, value]) => {
    if (value === "allow" || value === "ask" || value === "deny") {
      return [{ permission, pattern: "*", action: value, source }]
    }
    if (!value || typeof value !== "object" || Array.isArray(value)) return []
    return Object.entries(value).flatMap(([pattern, action]) =>
      action === "allow" || action === "ask" || action === "deny"
        ? [{ permission, pattern, action, source }]
        : [],
    )
  })
}

function formatRule(rule: PermissionRule) {
  return rule.pattern === "*" ? rule.permission : `${rule.permission}(${rule.pattern})`
}

function sourceLabel(source: DoctorPermissionSource["source"]) {
  if (source === "userSettings") return "user settings"
  if (source === "projectSettings") return "project settings"
  return "local settings"
}
