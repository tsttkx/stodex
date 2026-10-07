import type { Session } from "@stodex-ai/sdk/v2"
import type { MessageBundle } from "./state"

/** Keep reversible history in the cache; apply its frozen boundary only to presentation. */
export function visibleSessionMessages(messages: MessageBundle[], revert: Session["revert"]) {
  if (!revert) return messages
  const ordered = messages.toSorted((left, right) => left.info.time.created - right.info.time.created)
  const boundary = ordered.findIndex((message) => message.info.id === revert.messageID)
  const hidden = new Set(
    revert.messageIDs ??
      (boundary >= 0
        ? ordered
            .slice(boundary + (revert.partID || revert.boundary === "after" ? 1 : 0))
            .map((message) => message.info.id)
        : ordered
            .filter((message) =>
              revert.partID || revert.boundary === "after"
                ? message.info.id > revert.messageID
                : message.info.id >= revert.messageID,
            )
            .map((message) => message.info.id)),
  )
  const parts = revert.partIDs ? new Set(revert.partIDs) : undefined
  return messages
    .filter((message) => !hidden.has(message.info.id))
    .map((message) => {
      if (parts) {
        const visible = message.parts.filter((part) => !parts.has(part.id))
        return visible.length === message.parts.length ? message : { ...message, parts: visible }
      }
      if (message.info.id !== revert.messageID || !revert.partID) return message
      const index = message.parts.findIndex((part) => part.id === revert.partID)
      return index < 0 ? message : { ...message, parts: message.parts.slice(0, index) }
    })
}
