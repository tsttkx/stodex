/** Claude's session tag normalization, adapted to Stodex session metadata. */
export function normalizeClaudeTag(value: string) {
  return value
    .normalize("NFKC")
    .replace(/[\u0000-\u001f\u007f\u200b-\u200f\u202a-\u202e\u2060\u2066-\u2069]/g, "")
    .trim()
}

export function sessionTag(metadata: Record<string, unknown> | undefined) {
  const value = metadata?.claudeTag
  return typeof value === "string" && value.length > 0 ? value : undefined
}

export function withoutSessionTag(metadata: Record<string, unknown> | undefined) {
  return Object.fromEntries(Object.entries(metadata ?? {}).filter(([key]) => key !== "claudeTag"))
}

export const CLAUDE_PROMPT_COLORS = ["red", "blue", "green", "yellow", "purple", "orange", "pink", "cyan"] as const
const PROMPT_COLOR_THEME = {
  red: "red_FOR_SUBAGENTS_ONLY",
  blue: "blue_FOR_SUBAGENTS_ONLY",
  green: "green_FOR_SUBAGENTS_ONLY",
  yellow: "yellow_FOR_SUBAGENTS_ONLY",
  purple: "purple_FOR_SUBAGENTS_ONLY",
  orange: "orange_FOR_SUBAGENTS_ONLY",
  pink: "pink_FOR_SUBAGENTS_ONLY",
  cyan: "cyan_FOR_SUBAGENTS_ONLY",
} as const
const PROMPT_COLOR_RESET_ALIASES = new Set(["default", "reset", "none", "gray", "grey"])

export function sessionPromptColor(metadata: Record<string, unknown> | undefined) {
  const value = metadata?.claudePromptColor
  return typeof value === "string" && CLAUDE_PROMPT_COLORS.includes(value as (typeof CLAUDE_PROMPT_COLORS)[number])
    ? PROMPT_COLOR_THEME[value as (typeof CLAUDE_PROMPT_COLORS)[number]]
    : undefined
}

export function promptColorArgument(value: string) {
  const normalized = value.trim().toLowerCase()
  if (PROMPT_COLOR_RESET_ALIASES.has(normalized)) return "default" as const
  if (CLAUDE_PROMPT_COLORS.includes(normalized as (typeof CLAUDE_PROMPT_COLORS)[number])) return normalized
  return undefined
}

export function withoutSessionPromptColor(metadata: Record<string, unknown> | undefined) {
  return Object.fromEntries(Object.entries(metadata ?? {}).filter(([key]) => key !== "claudePromptColor"))
}
