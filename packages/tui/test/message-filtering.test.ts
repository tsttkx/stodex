import { expect, test } from "bun:test"
import { randomUUID } from "node:crypto"
import { dropTextInBriefTurns, filterForBriefTool } from "../src-claude/components/Messages"
import { presentationToolsFor } from "../src-claude/stodex/presentation-tools"
import type { AssistantMessage, AttachmentMessage, RenderableMessage } from "../src-claude/types/message"
import { applyGrouping } from "../src-claude/utils/groupToolUses"
import { createAssistantMessage, createUserMessage, normalizeMessages, reorderMessagesInUI } from "../src-claude/utils/uiMessages"

function calls(ids: string[], providerID?: string): AssistantMessage {
  return {
    type: "assistant",
    uuid: randomUUID(),
    message: {
      id: providerID,
      content: ids.map(id => ({ type: "tool_use", id, name: "Agent", input: { prompt: id } })),
    },
  }
}

test("tool groups retain response boundaries when the provider omits message IDs", () => {
  const first = calls(["first-a", "first-b"])
  const second = calls(["second-a", "second-b"])
  const normalized = normalizeMessages([first, second])
  expect(normalized.map(message => message.message.id)).toEqual([first.uuid, first.uuid, second.uuid, second.uuid])
  expect(new Set(normalized.map(message => message.uuid)).size).toBe(4)
  expect(first.message.id).toBeUndefined()

  const grouped = applyGrouping(normalized, presentationToolsFor(["Agent"]))
  expect(grouped.messages).toHaveLength(2)
  expect(grouped.messages.map(message => message.type === "grouped_tool_use"
    ? message.messages.map(item => item.message.content[0]?.id)
    : [])).toEqual([["first-a", "first-b"], ["second-a", "second-b"]])
  expect(applyGrouping(normalized, presentationToolsFor(["Agent"]), true).messages).toBe(normalized)
})

test("normalization preserves provider response IDs and direct grouping keeps unrelated messages separate", () => {
  expect(normalizeMessages([calls(["a", "b"], "provider-response")])
    .map(message => message.message.id)).toEqual(["provider-response", "provider-response"])
  const direct = [calls(["a"]), calls(["b"])]
  expect(applyGrouping(direct, presentationToolsFor(["Agent"])).messages).toEqual(direct)
})

test("reordering retains grouped rows while placing hooks and results beside their tool call", () => {
  const grouped = applyGrouping(normalizeMessages([calls(["group-a", "group-b"])]), presentationToolsFor(["Agent"]))
  const call = normalizeMessages([calls(["individual"])])[0]!
  const result = normalizeMessages([createUserMessage({ content: [{ type: "tool_result", tool_use_id: "individual", content: "result" }] })])[0]!
  const hooks: AttachmentMessage[] = ["PreToolUse", "PostToolUse"].map(hookEvent => ({
    type: "attachment",
    uuid: randomUUID(),
    attachment: { type: "hook_success", hookEvent, toolUseID: "individual", hookName: "validation", content: "ok" },
  }))
  const streaming = normalizeMessages([calls(["streaming"])])
  const input = [hooks[1]!, result, ...grouped.messages, call, hooks[0]!].filter(message => message.type !== "progress")
  expect(reorderMessagesInUI(input, streaming)).toEqual([...grouped.messages, call, hooks[0], result, hooks[1], ...streaming])
})

test("brief filtering preserves errors and human queued input without inspecting container content", () => {
  const queued: AttachmentMessage = {
    type: "attachment",
    uuid: randomUUID(),
    message: { id: "metadata-only" },
    attachment: { type: "queued_command", prompt: "continue", commandMode: "prompt" },
  }
  const notice: RenderableMessage = { type: "system", subtype: "informational", uuid: randomUUID(), content: "notice" }
  const error = { ...createAssistantMessage({ content: "provider error" }), isApiErrorMessage: true }
  const brief = createAssistantMessage({ content: [{ type: "tool_use", id: "brief", name: "Brief", input: {} }] })
  const result = createUserMessage({ content: [{ type: "tool_result", tool_use_id: "brief", content: "delivered" }] })
  const input = normalizeMessages([
    createAssistantMessage({ content: "working notes" }),
    queued,
    { ...queued, attachment: { ...queued.attachment, type: "queued_command", prompt: "notification", commandMode: "task-notification" } },
    { ...queued, attachment: { ...queued.attachment, type: "queued_command", prompt: "meta", commandMode: "prompt", isMeta: true } },
    notice,
    error,
    brief,
    result,
    createUserMessage({ content: [{ type: "tool_result", tool_use_id: "unrelated", content: "hidden" }] }),
    createUserMessage({ content: "hidden meta", isMeta: true }),
  ])
  expect(filterForBriefTool(input, ["Brief"]).map(message => message.uuid)).toEqual([queued.uuid, notice.uuid, error.uuid, brief.uuid, result.uuid])
})

test("text filtering only removes text from turns that delivered a brief", () => {
  const user = createUserMessage({ content: "first question" })
  const notes = createAssistantMessage({ content: "working notes" })
  const brief = createAssistantMessage({ content: [{ type: "tool_use", id: "brief", name: "Brief", input: {} }] })
  const next = createUserMessage({ content: "next question" })
  const answer = createAssistantMessage({ content: "visible answer" })
  const input = normalizeMessages([user, notes, brief, next, answer])
  expect(dropTextInBriefTurns(input, ["Brief"]).map(message => message.uuid)).toEqual([user.uuid, brief.uuid, next.uuid, answer.uuid])
  expect(dropTextInBriefTurns(input, ["DifferentTool"])).toBe(input)
})
