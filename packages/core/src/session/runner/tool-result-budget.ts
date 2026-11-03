export * as ToolResultBudget from "./tool-result-budget"

import {
  Message,
  type ContentPart,
  type ToolContent,
  type ToolResultPart,
  type ToolResultValue,
} from "@stodex-ai/llm"
import { Effect } from "effect"
import { ToolOutputStore } from "../../tool-output-store"
import type { SessionSchema } from "../schema"

export const MAX_TOOL_RESULTS_PER_MESSAGE_CHARS = 200_000

export type ContentReplacementState = {
  readonly seenIds: Set<string>
  readonly replacements: Map<string, string>
}

export type ContentReplacementRecord = {
  readonly kind: "tool-result"
  readonly toolUseId: string
  readonly replacement: string
}

type Candidate = {
  readonly toolUseId: string
  readonly content: string
  readonly isJson: boolean
  readonly size: number
}

export const create = (): ContentReplacementState => ({ seenIds: new Set(), replacements: new Map() })

export const clone = (source: ContentReplacementState): ContentReplacementState => ({
  seenIds: new Set(source.seenIds),
  replacements: new Map(source.replacements),
})

export const reconstruct = (
  messages: ReadonlyArray<Message>,
  records: ReadonlyArray<ContentReplacementRecord>,
  inheritedReplacements?: ReadonlyMap<string, string>,
) => {
  const state = create()
  const candidateIds = new Set(
    collectCandidatesByMessage(messages)
      .flat()
      .map((candidate) => candidate.toolUseId),
  )
  candidateIds.forEach((id) => state.seenIds.add(id))
  records.forEach((record) => {
    if (candidateIds.has(record.toolUseId)) state.replacements.set(record.toolUseId, record.replacement)
  })
  inheritedReplacements?.forEach((replacement, id) => {
    if (candidateIds.has(id) && !state.replacements.has(id)) state.replacements.set(id, replacement)
  })
  return state
}

export const apply = Effect.fn("ToolResultBudget.apply")(function* (input: {
  readonly sessionID: SessionSchema.ID
  readonly messages: ReadonlyArray<Message>
  readonly state: ContentReplacementState
  readonly skipToolNames?: ReadonlySet<string>
  readonly limit?: number
  readonly store: ToolOutputStore.Interface
}) {
  const candidatesByMessage = collectCandidatesByMessage(input.messages)
  const nameByToolUseId = input.skipToolNames?.size ? buildToolNameMap(input.messages) : undefined
  const replacementMap = new Map<string, string>()
  const toPersist: Candidate[] = []

  candidatesByMessage.forEach((candidates) => {
    const mustReapply = candidates.flatMap((candidate) => {
      const replacement = input.state.replacements.get(candidate.toolUseId)
      return replacement === undefined ? [] : [{ ...candidate, replacement }]
    })
    const frozen = candidates.filter(
      (candidate) => input.state.seenIds.has(candidate.toolUseId) && !input.state.replacements.has(candidate.toolUseId),
    )
    const fresh = candidates.filter((candidate) => !input.state.seenIds.has(candidate.toolUseId))

    mustReapply.forEach((candidate) => replacementMap.set(candidate.toolUseId, candidate.replacement))
    if (fresh.length === 0) {
      candidates.forEach((candidate) => input.state.seenIds.add(candidate.toolUseId))
      return
    }

    const skipped = fresh.filter((candidate) =>
      input.skipToolNames?.has(nameByToolUseId?.get(candidate.toolUseId) ?? ""),
    )
    skipped.forEach((candidate) => input.state.seenIds.add(candidate.toolUseId))
    const eligible = fresh.filter((candidate) => !skipped.includes(candidate))
    const frozenSize = frozen.reduce((total, candidate) => total + candidate.size, 0)
    const freshSize = eligible.reduce((total, candidate) => total + candidate.size, 0)
    const selected =
      frozenSize + freshSize > (input.limit ?? MAX_TOOL_RESULTS_PER_MESSAGE_CHARS)
        ? selectFreshToReplace(eligible, frozenSize, input.limit ?? MAX_TOOL_RESULTS_PER_MESSAGE_CHARS)
        : []
    const selectedIds = new Set(selected.map((candidate) => candidate.toolUseId))
    candidates
      .filter((candidate) => !selectedIds.has(candidate.toolUseId))
      .forEach((candidate) => input.state.seenIds.add(candidate.toolUseId))
    toPersist.push(...selected)
  })

  if (replacementMap.size === 0 && toPersist.length === 0)
    return { messages: input.messages, newlyReplaced: [] as ContentReplacementRecord[] }

  const persisted = yield* Effect.forEach(
    toPersist,
    (candidate) =>
      input.store
        .persist({
          sessionID: input.sessionID,
          toolCallID: candidate.toolUseId,
          content: candidate.content,
          isJson: candidate.isJson,
        })
        .pipe(
          Effect.map((result) => ({ candidate, result })),
          Effect.catch(() => Effect.succeed({ candidate })),
        ),
    { concurrency: "unbounded" },
  )
  const newlyReplaced = persisted.flatMap((item): ContentReplacementRecord[] => {
    input.state.seenIds.add(item.candidate.toolUseId)
    if (!("result" in item)) return []
    const replacement = ToolOutputStore.buildPersistedOutput(item.result)
    replacementMap.set(item.candidate.toolUseId, replacement)
    input.state.replacements.set(item.candidate.toolUseId, replacement)
    return [{ kind: "tool-result", toolUseId: item.candidate.toolUseId, replacement }]
  })

  if (replacementMap.size === 0) return { messages: input.messages, newlyReplaced: [] as ContentReplacementRecord[] }
  return { messages: replaceToolResultContents(input.messages, replacementMap), newlyReplaced }
})

function collectCandidatesByMessage(messages: ReadonlyArray<Message>) {
  const groups: Candidate[][] = []
  const seenAssistantIDs = new Set<string>()
  let current: Candidate[] = []
  const flush = () => {
    if (current.length > 0) groups.push(current)
    current = []
  }
  messages.forEach((message) => {
    if (message.role === "tool") current.push(...message.content.flatMap(candidateFromPart))
    if (message.role !== "assistant") return
    if (message.id !== undefined && seenAssistantIDs.has(message.id)) return
    flush()
    if (message.id !== undefined) seenAssistantIDs.add(message.id)
  })
  flush()
  return groups
}

function candidateFromPart(part: Message["content"][number]): Candidate[] {
  if (part.type !== "tool-result" || isAlreadyCompacted(part)) return []
  const content = resultContent(part.result)
  if (!content) return []
  return [{ toolUseId: part.id, content: content.value, isJson: content.isJson, size: content.value.length }]
}

function isAlreadyCompacted(part: ToolResultPart) {
  return (
    part.result.type === "text" &&
    typeof part.result.value === "string" &&
    (part.result.value === ToolOutputStore.TOOL_RESULT_CLEARED_MESSAGE ||
      part.result.value.startsWith(ToolOutputStore.PERSISTED_OUTPUT_TAG))
  )
}

function resultContent(result: ToolResultValue) {
  if (result.type === "content") {
    if (result.value.some((part: ToolContent) => part.type === "file")) return
    return {
      value: result.value
        .filter((part: ToolContent): part is { readonly type: "text"; readonly text: string } => part.type === "text")
        .map((part: { readonly type: "text"; readonly text: string }) => part.text)
        .join(""),
      isJson: false,
    }
  }
  if (typeof result.value === "string") return { value: result.value, isJson: result.type !== "text" }
  return { value: JSON.stringify(result.value) ?? String(result.value), isJson: true }
}

function buildToolNameMap(messages: ReadonlyArray<Message>) {
  return new Map(
    messages.flatMap((message) =>
      message.role === "assistant"
        ? message.content.flatMap((part: ContentPart) =>
            part.type === "tool-call" ? [[part.id, part.name] as const] : [],
          )
        : [],
    ),
  )
}

function selectFreshToReplace(fresh: ReadonlyArray<Candidate>, frozenSize: number, limit: number) {
  const sorted = [...fresh].sort((a, b) => b.size - a.size)
  const selected: Candidate[] = []
  let remaining = frozenSize + fresh.reduce((total, candidate) => total + candidate.size, 0)
  sorted.forEach((candidate) => {
    if (remaining <= limit) return
    selected.push(candidate)
    remaining -= candidate.size
  })
  return selected
}

function replaceToolResultContents(messages: ReadonlyArray<Message>, replacements: ReadonlyMap<string, string>) {
  return messages.map((message) => {
    if (
      message.role !== "tool" ||
      !message.content.some((part) => part.type === "tool-result" && replacements.has(part.id))
    )
      return message
    return Message.make({
      ...message,
      content: message.content.map((part) => {
        if (part.type !== "tool-result") return part
        const replacement = replacements.get(part.id)
        return replacement === undefined ? part : { ...part, result: { type: "text" as const, value: replacement } }
      }),
    })
  })
}
