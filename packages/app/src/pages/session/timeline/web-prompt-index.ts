import type { Part, Session, StodexClient, UserMessage } from "@stodex-ai/sdk/v2/client"
import { retry } from "@stodex-ai/core/util/retry"
import { loadSessionV2Page } from "@/context/session-v2-history"
import { revertedMessageIDs, visibleRevertParts } from "@/utils/session-revert"
import { webTaskNotification } from "@/utils/web-task-notification"

export function isIndexedPrompt(message: UserMessage, parts: Part[]) {
  return parts.some(part => part.type === "file" || part.type === "text" && !part.synthetic && !part.ignored)
    && !webTaskNotification(message, parts)
}

export function firstReplyText(parts: Part[]) {
  for (const part of parts) {
    if (part.type === "text" && !part.synthetic && !part.ignored && part.text.trim()) return part.text.trim().slice(0, 1000)
  }
}

export type WebPromptIndex = {
  prompts: Map<string, { id: string; created: number; label: string }>
  excerpts: Map<string, string>
  remote: boolean
}

export function promptIndexVersion(session?: Session) {
  if (!session) return
  const revert = session.revert
  return JSON.stringify([session.time.updated, revert?.revision, revert?.messageID, revert?.partID, revert?.boundary, revert?.messageIDs, revert?.partIDs])
}

export async function readRemotePromptIndex(client: StodexClient, sessionID: string, signal: AbortSignal): Promise<WebPromptIndex | null> {
  if (typeof client.session.promptIndex !== "function") return null
  const response = await client.session.promptIndex({ sessionID }, { signal, throwOnError: false })
  signal.throwIfAborted()
  if (Array.isArray(response.data?.prompts)) return {
    prompts: new Map(response.data.prompts.map(prompt => [prompt.id, prompt])),
    excerpts: new Map(),
    remote: true,
  }
  if (response.response?.status === 404 || response.response?.status === 405 || response.response?.headers.get("content-type")?.includes("text/html")) return null
  throw response.error ?? new Error("Invalid session prompt index")
}

export async function readLegacyPromptIndex(input: {
  client: StodexClient
  session: Session
  before: string
  label: (id: string, parts: Part[]) => string
  signal: AbortSignal
}): Promise<WebPromptIndex> {
  // Older servers expose only the two paginated message stores.
  const prompts = new Map<string, { id: string; created: number; label: string }>()
  const replies = new Map<string, { parent: string; created: number; text: string }>()
  const projected = new Set<string>()
  const seen = new Set<string>()
  let cursor: string | undefined = input.before
  while (cursor) {
    input.signal.throwIfAborted()
    if (seen.has(cursor)) throw new Error("Session history cursor did not advance.")
    seen.add(cursor)
    const before: string = cursor
    const page = await retry(() => loadSessionV2Page(input.client, input.session, 64, before, input.signal, "prompt-index"))
    input.signal.throwIfAborted()
    const hidden = revertedMessageIDs(page.items.map(item => item.info), input.session.revert)
    // A projected record can supersede a legacy record on a different page,
    // including when the replacement itself is hidden.
    for (const id of page.projectedIDs) {
      projected.add(id)
      prompts.delete(id)
      replies.delete(id)
    }
    for (const { info, parts } of page.items) {
      if (hidden.has(info.id) || projected.has(info.id) && !page.projectedIDs.has(info.id)) continue
      const visible = visibleRevertParts(parts, info.id, input.session.revert)
      if (info.role === "user") {
        if (isIndexedPrompt(info, visible)) prompts.set(info.id, {
          id: info.id, created: info.time.created, label: input.label(info.id, visible).slice(0, 1000),
        })
        continue
      }
      const text = firstReplyText(visible)
      if (text) replies.set(info.id, { parent: info.parentID, created: info.time.created, text })
    }
    cursor = page.cursor
  }
  const excerpts = new Map<string, string>()
  for (const reply of [...replies.values()].sort((a, b) => a.created - b.created)) {
    if (!excerpts.has(reply.parent)) excerpts.set(reply.parent, reply.text)
  }
  return { prompts: new Map([...prompts].sort(([, a], [, b]) => a.created - b.created || a.id.localeCompare(b.id))), excerpts, remote: false }
}
