import type { Session, StodexClient } from "@stodex-ai/sdk/v2/client"
import { taskTitle } from "@stodex-ai/core/util/session-title"
export { isDefaultSessionTitle, taskTitle } from "@stodex-ai/core/util/session-title"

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
    const title = response.data.data
      .filter((message) => message.type === "user" && message.metadata?.taskNotification !== true)
      .map((message) => message.type === "user" ? taskTitle(message.text) || taskTitle(message.files?.[0]?.name || "") : "")
      .find(Boolean)
    if (title) return title
    cursor = response.data.cursor.next
    if (cursor && seen.has(cursor)) return ""
    if (cursor) seen.add(cursor)
  } while (cursor)
  return ""
}
