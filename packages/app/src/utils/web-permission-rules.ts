import type { PermissionActionConfig, PermissionConfig, PermissionSavedInfo } from "@stodex-ai/sdk/v2"

export const permissionSources = ["localSettings", "projectSettings", "userSettings"] as const
export type WebPermissionSource = (typeof permissionSources)[number]
export type WebPermissionRule = {
  source: WebPermissionSource | "saved"
  tool: string
  pattern: string
  action: PermissionActionConfig
  id?: string
}

// Tool-name boundary from src-ink/claude-permissions-panel.tsx.
const displayNames: Record<string, string> = {
  task: "Agent",
  question: "AskUserQuestion",
  bash: "Bash",
  edit: "Edit",
  plan_exit: "ExitPlanMode",
  glob: "Glob",
  grep: "Grep",
  task_stop: "KillShell",
  notebook_edit: "NotebookEdit",
  read: "Read",
  skill: "Skill",
  todowrite: "TodoWrite",
  webfetch: "WebFetch",
  websearch: "WebSearch",
  write: "Write",
}

export function webPermissionText(rule: Pick<WebPermissionRule, "tool" | "pattern">) {
  const name = Object.hasOwn(displayNames, rule.tool) ? displayNames[rule.tool] : rule.tool
  if (rule.pattern === "*") return name
  return `${name}(${rule.pattern.replace(/\\/g, "\\\\").replace(/\(/g, "\\(").replace(/\)/g, "\\)")})`
}

// CCB permissionRuleParser escaping, with invalid expressions rejected rather than stored as unknown tools.
export function parseWebPermission(text: string): Pick<WebPermissionRule, "tool" | "pattern"> | undefined {
  const value = text.trim()
  const open = unescapedParenthesis(value, "(", false)
  const close = unescapedParenthesis(value, ")", true)
  if (open < 0 && close >= 0) return
  if (open >= 0 && (close <= open || close !== value.length - 1)) return
  const name = open < 0 ? value : value.slice(0, open)
  if (!name || /[\s()]/.test(name)) return
  const normalized = name === "Task" ? "Agent" : name
  const tool = Object.entries(displayNames).find(([, display]) => display === normalized)?.[0] ?? normalized
  const raw = open < 0 ? "*" : value.slice(open + 1, close)
  if (unescapedParenthesis(raw, "(", false) >= 0 || unescapedParenthesis(raw, ")", false) >= 0) return
  const pattern = raw ? raw.replace(/\\\(/g, "(").replace(/\\\)/g, ")").replace(/\\\\/g, "\\") : "*"
  return { tool, pattern }
}

function unescapedParenthesis(value: string, character: string, last: boolean) {
  const indices = Array.from({ length: value.length }, (_, index) => index)
  if (last) indices.reverse()
  return (
    indices.find((index) => {
      if (value[index] !== character) return false
      let count = 0
      for (let cursor = index - 1; cursor >= 0 && value[cursor] === "\\"; cursor--) count++
      return count % 2 === 0
    }) ?? -1
  )
}

export function webPermissionRules(permission: PermissionConfig, source: WebPermissionSource): WebPermissionRule[] {
  if (typeof permission === "string") return [{ source, tool: "*", pattern: "*", action: permission }]
  return Object.entries(permission).flatMap(([tool, value]) => {
    if (!value) return []
    if (typeof value === "string") return [{ source, tool, pattern: "*", action: value }]
    return Object.entries(value).map(([pattern, action]) => ({ source, tool, pattern, action }))
  })
}

export function webSavedPermissionRules(saved: readonly PermissionSavedInfo[], projectID: string): WebPermissionRule[] {
  return saved
    .filter((item) => item.projectID === projectID)
    .map((item) => ({
      source: "saved",
      tool: item.action,
      pattern: item.resource,
      action: "allow",
      id: item.id,
    }))
}

export function editWebPermission(
  permission: PermissionConfig,
  rule: Pick<WebPermissionRule, "tool" | "pattern" | "action">,
  remove = false,
): PermissionConfig {
  const current: Exclude<PermissionConfig, string> = typeof permission === "string" ? { "*": permission } : permission
  const value = Object.hasOwn(current, rule.tool) ? current[rule.tool] : undefined
  if (remove) {
    if (!value) return current
    if (typeof value === "string") {
      if (rule.pattern !== "*") return current
      if (value !== rule.action) throw new Error("This permission rule changed. Refresh before deleting it.")
      return Object.fromEntries(Object.entries(current).filter(([name]) => name !== rule.tool))
    }
    if (!Object.hasOwn(value, rule.pattern)) return current
    if (value[rule.pattern] !== rule.action)
      throw new Error("This permission rule changed. Refresh before deleting it.")
    const nested = Object.fromEntries(Object.entries(value).filter(([pattern]) => pattern !== rule.pattern))
    return Object.keys(nested).length
      ? { ...current, [rule.tool]: nested }
      : Object.fromEntries(Object.entries(current).filter(([name]) => name !== rule.tool))
  }
  if (rule.pattern === "*" && typeof value !== "object") return { ...current, [rule.tool]: rule.action }
  return {
    ...current,
    [rule.tool]: { ...(typeof value === "object" ? value : value ? { "*": value } : {}), [rule.pattern]: rule.action },
  }
}

export function workspacePermissionPattern(directory: string) {
  return `${directory.replace(/[\\/]+$/, "")}${directory.includes("\\") ? "\\" : "/"}*`
}
