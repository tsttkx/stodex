import { expect, test } from "bun:test"
import { ToolGuidance } from "@opencode-ai/core/session/runner/tool-guidance"
import { DeferredTools } from "@opencode-ai/core/session/runner/deferred-tools"
import { ToolDefinition, Model } from "@opencode-ai/llm"
import { route } from "@opencode-ai/llm/protocols/openai-chat"

test("session checklist guidance uses the actual Stodex tool name and skips trivial work", () => {
  const guidance = ToolGuidance.render([{ name: "todowrite" }, { name: "TaskCreate" }, { name: "TaskUpdate" }])
  expect(guidance).toContain("with todowrite")
  expect(guidance).toContain("in_progress")
  expect(guidance).toContain("Skip tracking for trivial")
  expect(guidance).not.toContain("with TaskCreate")
})

test("guidance never advertises absent task or question tools", () => {
  expect(ToolGuidance.render([{ name: "echo" }])).toBeUndefined()
  const guidance = ToolGuidance.render([{ name: "read" }, { name: "grep" }])
  expect(guidance).toContain("use read")
  expect(guidance).toContain("use grep")
  expect(guidance).not.toContain("todowrite")
  expect(guidance).not.toContain("question")
  expect(ToolGuidance.render([{ name: "TaskCreate" }, { name: "TaskUpdate" }])).toContain("TaskUpdate")
})

test("non-Anthropic requests receive deferred builtins directly", () => {
  const tools = ["ToolSearch", "todowrite", "question"].map(
    (name) =>
      new ToolDefinition({
        name,
        description: name,
        inputSchema: {},
        deferLoading: name !== "ToolSearch",
      }),
  )
  const model = Model.make({
    id: "gpt-5",
    provider: "test",
    route,
  })
  const prepared = DeferredTools.prepare({ model, tools, messages: [] })
  expect(prepared.enabled).toBe(false)
  expect(prepared.tools.map((tool) => tool.name)).toEqual(["todowrite", "question"])
  expect(prepared.tools.every((tool) => !tool.deferLoading)).toBe(true)
  expect(ToolGuidance.render(tools, prepared.enabled)).not.toContain("Use ToolSearch")
  expect(ToolGuidance.render(tools, true)).toContain("Use ToolSearch")
})
