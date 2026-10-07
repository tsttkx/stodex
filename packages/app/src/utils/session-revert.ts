import type { Message, Part, Session, UserMessage } from "@stodex-ai/sdk/v2/client"

/** Native IDs are opaque: prefer the server's frozen tail over lexical ID comparisons. */
export function revertedMessageIDs(messages: readonly Message[], revert: Session["revert"]) {
  if (!revert) return new Set<string>()
  if (revert.messageIDs) return new Set(revert.messageIDs)
  const ordered = messages.toSorted((a, b) => a.time.created - b.time.created)
  const index = ordered.findIndex((message) => message.id === revert.messageID)
  if (index >= 0)
    return new Set(
      ordered.slice(index + (revert.partID || revert.boundary === "after" ? 1 : 0)).map((message) => message.id),
    )
  // Historical legacy pages may not contain the saved boundary yet.
  return new Set(
    messages
      .filter((message) =>
        revert.partID || revert.boundary === "after" ? message.id > revert.messageID : message.id >= revert.messageID,
      )
      .map((message) => message.id),
  )
}

/** A partial legacy boundary keeps its message and hides only its frozen part tail. */
export function visibleRevertParts(parts: Part[], messageID: string, revert: Session["revert"]) {
  if (!revert) return parts
  if (revert.messageIDs?.includes(messageID)) return []
  if (revert.partIDs) {
    const hidden = new Set(revert.partIDs)
    return parts.filter((part) => !hidden.has(part.id))
  }
  if (revert.messageID !== messageID || !revert.partID) return parts
  const index = parts.findIndex((part) => part.id === revert.partID)
  return index < 0 ? parts : parts.slice(0, index)
}

export function nextRevertedUser(messages: readonly UserMessage[], revert: Session["revert"], afterID: string) {
  const ids =
    revert?.messageIDs ?? messages.toSorted((a, b) => a.time.created - b.time.created).map((message) => message.id)
  const index = ids.indexOf(afterID)
  if (index < 0) return
  const users = new Map(messages.map((message) => [message.id, message]))
  return ids
    .slice(index + 1)
    .flatMap((id) => users.get(id) ?? [])
    .at(0)
}
