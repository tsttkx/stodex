export * as Microcompact from "./microcompact"

import { Message, type QuerySource, type ToolResultPart } from "@stodex-ai/llm"
import type { Config } from "../../config"
import { ToolOutputStore } from "../../tool-output-store"
import { CompactionToolOutput } from "../compaction-tool-output"

export type Settings = {
  readonly enabled: boolean
  readonly gapThresholdMinutes: number
  readonly keepRecent: number
}

export type Replacement = {
  readonly toolUseID: string
  readonly replacement: string
}

const defaults: Settings = {
  enabled: false,
  gapThresholdMinutes: 60,
  keepRecent: 5,
}

const compactableTools = new Set([
  "read",
  "bash",
  "grep",
  "glob",
  "websearch",
  "webfetch",
  "edit",
  "write",
  "apply_patch",
])

export const settings = (documents: readonly Config.Entry[]) =>
  documents
    .filter((entry): entry is Config.Document => entry.type === "document")
    .flatMap((entry) =>
      entry.info.compaction?.time_based_microcompact ? [entry.info.compaction.time_based_microcompact] : [],
    )
    .reduce<Settings>(
      (result, current) => ({
        enabled: current.enabled ?? result.enabled,
        gapThresholdMinutes: current.gapThresholdMinutes ?? result.gapThresholdMinutes,
        keepRecent: current.keepRecent ?? result.keepRecent,
      }),
      defaults,
    )

export const apply = (input: {
  readonly messages: ReadonlyArray<Message>
  readonly querySource: QuerySource
  readonly lastAssistantTime?: number
  readonly settings: Settings
  readonly now?: number
}) => {
  if (!input.settings.enabled || !input.querySource.startsWith("repl_main_thread"))
    return { messages: input.messages, replacements: [] as Replacement[] }
  if (input.lastAssistantTime === undefined) return { messages: input.messages, replacements: [] as Replacement[] }
  const gapMinutes = ((input.now ?? Date.now()) - input.lastAssistantTime) / 60_000
  if (!Number.isFinite(gapMinutes) || gapMinutes < input.settings.gapThresholdMinutes)
    return { messages: input.messages, replacements: [] as Replacement[] }

  const compactableIDs = input.messages.flatMap((message) =>
    message.role === "assistant"
      ? message.content.flatMap((part) =>
          part.type === "tool-call" && compactableTools.has(part.name) ? [part.id] : [],
        )
      : [],
  )
  const keep = new Set(compactableIDs.slice(-Math.max(1, input.settings.keepRecent)))
  const clear = new Set(compactableIDs.filter((id) => !keep.has(id)))
  if (clear.size === 0) return { messages: input.messages, replacements: [] as Replacement[] }

  const replacements: Replacement[] = []
  const messages = input.messages.map((message) => {
    if (!message.content.some((part) => shouldClear(part, clear))) return message
    return Message.make({
      ...message,
      content: message.content.map((part) => {
        if (!shouldClear(part, clear)) return part
        replacements.push({ toolUseID: part.id, replacement: ToolOutputStore.TOOL_RESULT_CLEARED_MESSAGE })
        return { ...part, result: { type: "text" as const, value: ToolOutputStore.TOOL_RESULT_CLEARED_MESSAGE } }
      }),
    })
  })
  return { messages, replacements }
}

function shouldClear(part: Message["content"][number], clear: ReadonlySet<string>): part is ToolResultPart {
  return (
    part.type === "tool-result" &&
    clear.has(part.id) &&
    // A persisted preview can be the only pointer to facts no model has seen.
    // Keep it visible to compaction's coverage check and full-output recovery.
    CompactionToolOutput.previews(part.result).length === 0 &&
    !(part.result.type === "text" && part.result.value === ToolOutputStore.TOOL_RESULT_CLEARED_MESSAGE)
  )
}
