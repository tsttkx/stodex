import { describe, expect, test } from "bun:test"
import { BaseInstructions } from "@stodex-ai/core/session/base-instructions"
import PROMPT_ANTHROPIC from "../src/session/prompt/anthropic.txt"
import PROMPT_BEAST from "../src/session/prompt/beast.txt"
import PROMPT_CODEX from "../src/session/prompt/codex.txt"
import PROMPT_DEFAULT from "../src/session/prompt/default.txt"
import PROMPT_GEMINI from "../src/session/prompt/gemini.txt"
import PROMPT_GPT from "../src/session/prompt/gpt.txt"
import PROMPT_KIMI from "../src/session/prompt/kimi.txt"
import PROMPT_TRINITY from "../src/session/prompt/trinity.txt"

describe("Session base instructions", () => {
  test("identifies every supported model family as Stodex without upstream help redirects", () => {
    for (const model of [
      "gpt-4o",
      "gpt-5.6-sol",
      "gpt-5-codex",
      "gemini-2.5-pro",
      "claude-sonnet-4-6",
      "trinity",
      "kimi",
      "grok-4.6",
    ]) {
      const prompt = BaseInstructions.select(model).join("\n")
      expect(prompt).toStartWith("You are Stodex")
      expect(prompt).not.toMatch(/(?:opencode|stodex)\.ai|anomalyco\/(?:opencode|stodex)|you are opencode/i)
    }
  })
  test("selects the exact provider/model prompt using the legacy provider precedence", () => {
    expect(BaseInstructions.select("gpt-4o")).toEqual([PROMPT_BEAST])
    expect(BaseInstructions.select("o1-preview")).toEqual([PROMPT_BEAST])
    expect(BaseInstructions.select("o3-mini")).toEqual([PROMPT_BEAST])
    expect(BaseInstructions.select("gpt-5-codex")).toEqual([PROMPT_CODEX])
    expect(BaseInstructions.select("gpt-5")).toEqual([PROMPT_GPT])
    expect(BaseInstructions.select("gemini-2.5-pro")).toEqual([PROMPT_GEMINI])
    expect(BaseInstructions.select("claude-sonnet-4-6")).toEqual([PROMPT_ANTHROPIC])
    expect(BaseInstructions.select("Arcee-AI/Trinity-Large")).toEqual([PROMPT_TRINITY])
    expect(BaseInstructions.select("MoonshotAI/Kimi-K2")).toEqual([PROMPT_KIMI])
    expect(BaseInstructions.select("unknown-model")).toEqual([PROMPT_DEFAULT])
  })

  test("uses Claude Code 2.1.251 task admission guidance for Anthropic models", () => {
    expect(PROMPT_ANTHROPIC).toContain(
      "When given an unclear or generic instruction, consider it in the context of these software engineering tasks and the current working directory.",
    )
    expect(PROMPT_ANTHROPIC).toContain(
      "If a user asks about or wants you to modify a file, read it first. Understand existing code before suggesting modifications.",
    )
    expect(PROMPT_ANTHROPIC).toContain(
      "Escalate to the user with AskUserQuestion only when you're genuinely stuck after investigation, not as a first response to friction.",
    )
    expect(PROMPT_ANTHROPIC).not.toContain("Use these tools VERY frequently")
    expect(PROMPT_ANTHROPIC).not.toContain("IMPORTANT: Always use the TodoWrite tool")
  })
})
