import { expect, test } from "bun:test"
import {
  formatCompactSummary,
  getCompactPrompt,
  getCompactUserSummaryMessage,
  getPartialCompactPrompt,
} from "../src-claude/services/compact/prompt"
import { shouldAutoCompact } from "../src-claude/services/compact/autoCompact"
import type { ToolUseContext } from "../src-claude/Tool"
import type { AgentDefinition } from "../src-claude/tools/AgentTool/types"
import { countUserPromptsInMessages } from "../src-claude/utils/attribution"
import { buildEffectiveSystemPrompt } from "../src-claude/utils/systemPrompt"

test("compaction formats the summary and preserves transcript recovery and continuation instructions", () => {
  const raw = "<analysis>draft reasoning</analysis>\n<summary>\nVerified result\n</summary>"
  expect(formatCompactSummary(raw)).toBe("Summary:\nVerified result")
  const compacted = getCompactUserSummaryMessage(raw, true, "/session/transcript.jsonl", true)
  expect(compacted).toContain("Summary:\nVerified result")
  expect(compacted).not.toContain("draft reasoning")
  expect(compacted).toContain("read the full transcript at: /session/transcript.jsonl")
  expect(compacted).toContain("Recent messages are preserved verbatim.")
  expect(compacted).toContain(
    "Continue the conversation from where it left off without asking the user any further questions.",
  )
  expect(getCompactUserSummaryMessage(raw)).not.toContain("Continue the conversation")
  expect(getCompactUserSummaryMessage(raw)).not.toContain("read the full transcript")
})

test.each([
  ["full", getCompactPrompt],
  ["from", (instructions: string) => getPartialCompactPrompt(instructions, "from")],
  ["up_to", (instructions: string) => getPartialCompactPrompt(instructions, "up_to")],
] as const)("%s compaction keeps custom instructions and the no-tools requirement", (_name, prompt) => {
  const text = prompt("Retain evidence and unresolved failures.")
  expect(text.startsWith("CRITICAL: Respond with TEXT ONLY. Do NOT call any tools.")).toBe(true)
  expect(text).toContain("Additional Instructions:\nRetain evidence and unresolved failures.")
  expect(text.endsWith("Tool calls will be rejected and you will fail the task.")).toBe(true)
  expect(prompt("   ")).not.toContain("Additional Instructions:")
})

test.each(["session_memory", "compact"] as const)(
  "%s cannot recursively trigger automatic compaction",
  async (source) => {
    expect(await shouldAutoCompact([], "unused-model", source)).toBe(false)
  },
)

const toolUseContext: Pick<ToolUseContext, "options"> = {
  options: {
    commands: [],
    debug: false,
    mainLoopModel: "host-model",
    tools: [],
    verbose: false,
    thinkingConfig: { type: "disabled" },
    mcpClients: [],
    mcpResources: {},
    isNonInteractiveSession: false,
    agentDefinitions: { activeAgents: [], allAgents: [] },
  },
}

test("system prompt priority preserves override, agent, custom, default, and append behavior", () => {
  const options = {
    mainThreadAgentDefinition: undefined,
    toolUseContext,
    customSystemPrompt: undefined,
    defaultSystemPrompt: ["default one", "default two"],
    appendSystemPrompt: "append",
  }
  expect(buildEffectiveSystemPrompt(options)).toEqual(["default one", "default two", "append"])
  expect(buildEffectiveSystemPrompt({ ...options, customSystemPrompt: "custom" })).toEqual(["custom", "append"])
  const agent: AgentDefinition = {
    agentType: "reviewer",
    whenToUse: "Review evidence",
    source: "projectSettings",
    getSystemPrompt: () => "agent",
  }
  expect(
    buildEffectiveSystemPrompt({ ...options, mainThreadAgentDefinition: agent, customSystemPrompt: "custom" }),
  ).toEqual(["agent", "append"])
  expect(
    buildEffectiveSystemPrompt({ ...options, mainThreadAgentDefinition: agent, overrideSystemPrompt: "override" }),
  ).toEqual(["override"])
  expect(buildEffectiveSystemPrompt({ ...options, appendSystemPrompt: undefined })).toEqual([
    "default one",
    "default two",
  ])
})

test("built-in agent prompts receive the actual tool context", () => {
  const agent: AgentDefinition = {
    agentType: "general",
    whenToUse: "Use the host context",
    source: "built-in",
    baseDir: "built-in",
    getSystemPrompt(input) {
      expect(input.toolUseContext.options).toBe(toolUseContext.options)
      return `Use ${input.toolUseContext.options.mainLoopModel}`
    },
  }
  expect(
    buildEffectiveSystemPrompt({
      mainThreadAgentDefinition: agent,
      toolUseContext,
      customSystemPrompt: undefined,
      defaultSystemPrompt: ["default"],
      appendSystemPrompt: undefined,
    }),
  ).toEqual(["Use host-model"])
})

test("attribution counts user contributions without counting tool results or terminal output", () => {
  expect(
    countUserPromptsInMessages([
      { type: "user", message: { content: "Review these files" } },
      { type: "user", message: { content: [{ type: "image", source: {} }] } },
      { type: "user", message: { content: [{ type: "document", source: {} }] } },
      { type: "user", message: { content: [{ type: "text", text: "Keep the evidence" }] } },
      { type: "user", message: { content: [{ type: "tool_result", content: "result" }] } },
      { type: "user", message: { content: "<bash-stdout>output</bash-stdout>" } },
      { type: "assistant", message: { content: "answer" } },
      { type: "user", message: { content: "  " } },
      { type: "user" },
    ]),
  ).toBe(4)
})
