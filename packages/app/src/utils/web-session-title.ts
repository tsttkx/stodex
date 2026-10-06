import type { Session, StodexClient } from "@stodex-ai/sdk/v2/client"

export function isDefaultSessionTitle(title?: string) {
  return !title?.trim() || /^(New session|Child session)( - \d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z)?$/.test(title)
}

export function taskTitle(text: string) {
  const title = text.trim().replace(/\s+/g, " ")
  const characters = Array.from(title)
  return characters.length > 120 ? `${characters.slice(0, 117).join("")}...` : title
}

// Read the beginning, independently of the timeline's newest-first pagination.
// Only unnamed sessions need this request; callers share its cached result.
export async function loadWebSessionTitle(client: StodexClient, session: Pick<Session, "id">) {
  let cursor: string | undefined
  const seen = new Set<string>()
  do {
    const response = await client.v2.session.messages(
      { sessionID: session.id, limit: 20, ...(cursor ? { cursor } : { order: "asc" as const }) },
      { throwOnError: false },
    )
    if (response.error) {
      if (response.response?.status === 404) return ""
      throw response.error
    }
    const message = response.data.data.find(
      (message) => message.type === "user" && message.metadata?.taskNotification !== true,
    )
    if (message?.type === "user") return taskTitle(message.text || message.files?.[0]?.name || "")
    cursor = response.data.cursor.next
    if (cursor && seen.has(cursor)) return ""
    if (cursor) seen.add(cursor)
  } while (cursor)
  return ""
}
