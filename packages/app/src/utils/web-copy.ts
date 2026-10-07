import type { Message, Part, Session } from "@stodex-ai/sdk/v2/client"
import { marked } from "marked"
import { revertedMessageIDs, visibleRevertParts } from "./session-revert"
import { formatServerError } from "./server-errors"

// Stodex CLI claude-copy.ts / CCB commands/copy/copy.tsx. The Web boundary
// supplies loaded, visible messages; assistant text and the 20-message cap match CLI.
export function collectWebCopyTexts(input: {
  messages: readonly Message[]
  parts: Record<string, Part[] | undefined>
  revert?: Session["revert"]
}) {
  const hidden = revertedMessageIDs(input.messages, input.revert)
  return input.messages
    .toSorted((a, b) => a.time.created - b.time.created)
    .toReversed()
    .filter((message) => message.role === "assistant" && !hidden.has(message.id))
    .flatMap((message) => {
      const text = visibleRevertParts(input.parts[message.id] ?? [], message.id, input.revert)
        .filter((part) => part.type === "text" && !part.synthetic)
        .map((part) => (part.type === "text" ? part.text : ""))
        .join("\n\n")
        .trim()
      return text ? [text] : []
    })
    .slice(0, 20)
}

export function selectWebCopyText(texts: readonly string[], argument?: string) {
  if (!texts.length) return { error: "No assistant message to copy" }
  const value = argument?.trim()
  const index = value ? Number(value) : 1
  if (!Number.isInteger(index) || index < 1)
    return { error: `Usage: /copy [N] where N is 1 (latest), 2, 3, … Got: ${value}` }
  if (index > texts.length)
    return { error: `Only ${texts.length} assistant ${texts.length === 1 ? "message" : "messages"} available to copy` }
  return { text: texts[index - 1]!, age: index - 1 }
}

export function webCopyCodeBlocks(text: string) {
  return marked.lexer(text).flatMap((token) => (token.type === "code" ? [{ code: token.text, lang: token.lang }] : []))
}

export function webCopyFilename(lang?: string) {
  const extension = lang?.replace(/[^a-zA-Z0-9]/g, "")
  return `copy.${extension && extension !== "plaintext" ? extension : "txt"}`
}

export function webCopyError(error: unknown) {
  return error && typeof error === "object" && "message" in error && typeof error.message === "string"
    ? error.message
    : formatServerError(error)
}

export async function writeWebClipboard(text: string, current: () => boolean = () => true) {
  if (!current()) return
  const fallback = (failure?: unknown) => {
    if (!current()) return
    const previous = document.activeElement
    // A body-level textarea sits outside the modal focus trap. execCommand can
    // still return true there while copying an empty/unrelated selection.
    const container =
      previous?.closest('[role="dialog"], [role="alertdialog"]') ??
      Array.from(document.querySelectorAll<HTMLElement>('[role="dialog"], [role="alertdialog"]')).findLast(
        (element) => element.getClientRects().length > 0,
      ) ??
      document.body
    const textarea = document.createElement("textarea")
    textarea.value = text
    textarea.setAttribute("readonly", "")
    textarea.style.position = "fixed"
    textarea.style.opacity = "0"
    textarea.style.pointerEvents = "none"
    container.appendChild(textarea)
    try {
      textarea.focus({ preventScroll: true })
      textarea.select()
      textarea.setSelectionRange(0, textarea.value.length)
      if (
        document.activeElement === textarea &&
        textarea.selectionStart === 0 &&
        textarea.selectionEnd === textarea.value.length &&
        document.execCommand("copy")
      )
        return
      throw failure ?? new Error("Clipboard is unavailable in this browser")
    } finally {
      textarea.remove()
      if (previous instanceof HTMLElement && previous.isConnected) previous.focus({ preventScroll: true })
    }
  }
  if (navigator.clipboard?.writeText) return navigator.clipboard.writeText(text).catch(fallback)
  fallback()
}

export function downloadWebCopy(text: string, filename: string) {
  const url = URL.createObjectURL(new Blob([text], { type: "text/plain;charset=utf-8" }))
  const link = document.createElement("a")
  link.href = url
  link.download = filename
  document.body.appendChild(link)
  link.click()
  link.remove()
  // Browser download owns this URL after the click; releasing on the next task
  // avoids revoking it before the browser has consumed the navigation.
  setTimeout(() => URL.revokeObjectURL(url), 0)
}
