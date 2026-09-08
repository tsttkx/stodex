import { describe, expect, test } from "bun:test"
import { CLAUDE_PROMPT_COLORS, normalizeClaudeTag, promptColorArgument, sessionPromptColor, sessionTag, withoutSessionPromptColor, withoutSessionTag } from "../src-ink/claude-tag"

describe("Claude session tags", () => {
  test("normalizes unicode and strips hidden control characters", () => {
    expect(normalizeClaudeTag("  Ｂｕｇ\u200bfix  ")).toBe("Bugfix")
  })

  test("reads only non-empty string metadata tags", () => {
    expect(sessionTag({ claudeTag: "wip" })).toBe("wip")
    expect(sessionTag({ claudeTag: "" })).toBeUndefined()
    expect(sessionTag({ claudeTag: 42 })).toBeUndefined()
  })

  test("removes only the Claude tag metadata", () => {
    expect(withoutSessionTag({ claudeTag: "wip", permissionMode: "default" })).toEqual({ permissionMode: "default" })
  })

  test("matches Claude prompt color arguments and persistence", () => {
    expect(promptColorArgument(" RED ")).toBe("red")
    expect(promptColorArgument("reset")).toBe("default")
    expect(promptColorArgument("invalid")).toBeUndefined()
    expect(sessionPromptColor({ claudePromptColor: "cyan" })).toBe("cyan_FOR_SUBAGENTS_ONLY")
    expect(sessionPromptColor({ claudePromptColor: "default" })).toBeUndefined()
    expect(withoutSessionPromptColor({ claudePromptColor: "cyan", claudeTag: "wip" })).toEqual({ claudeTag: "wip" })
    expect(CLAUDE_PROMPT_COLORS).toContain("purple")
  })
})
