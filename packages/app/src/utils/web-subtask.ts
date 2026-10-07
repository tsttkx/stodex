import type { PromptInput } from "@stodex-ai/sdk/v2/client"

/** Use the CLI's durable fork admission, not a model interpretation of a slash command. */
export function webSubtaskPrompt(text: string): PromptInput {
  if (!text.trim()) throw new Error("Usage: /subtask <task>")
  return {
    text: `/subtask ${text}`,
    execution: { interactive: true },
    subtask: { agent: "fork", description: text.slice(0, 120), prompt: text, command: "subtask" },
  }
}
