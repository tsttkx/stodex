import type { Session, SessionMessage, StodexClient } from "@stodex-ai/sdk/v2/client"
import { adaptSessionMessages, isHiddenWorkflowInput } from "./session-v2-messages"

export async function loadSessionV2Page(
  client: StodexClient,
  session: Session,
  limit: number,
  before?: string,
  signal?: AbortSignal,
) {
  signal?.throwIfAborted()
  const cursors = new URLSearchParams(before)
  const [legacy, projected] = await Promise.all([
    before && !cursors.has("legacy")
      ? undefined
      : client.session.messages(
          { sessionID: session.id, limit, before: cursors.get("legacy") ?? undefined },
          { throwOnError: true, signal },
        ),
    before && !cursors.has("projected")
      ? undefined
      : projectedPage(
          client,
          {
            sessionID: session.id,
            limit: Math.min(limit, 200),
            // Fetch the latest turn through its prompt in one bounded page for
            // root and child sessions. Older hosts still use the small limit.
            ...(!before && limit <= 2 ? { promptLimit: 32 } : {}),
            ...(cursors.get("projected") ? { cursor: cursors.get("projected")! } : { order: "desc" as const }),
          },
          signal,
        ),
  ])
  const messages: SessionMessage[] = [...(projected?.data?.data ?? [])]
  let next = projected?.data?.cursor?.next
  const seen = new Set<string>(cursors.has("projected") ? [cursors.get("projected")!] : [])
  // A turn can span several provider messages. Include its preceding prompt so
  // the existing Web turn projection never invents a parent from another turn.
  while (next && (messages.length < limit || needsPromptParent(messages))) {
    signal?.throwIfAborted()
    if (seen.has(next)) throw new Error("Session history cursor did not advance.")
    seen.add(next)
    const page = await projectedPage(
      client,
      {
        sessionID: session.id,
        cursor: next,
        limit: messages.length < limit ? Math.min(limit - messages.length, 200) : 1,
        ...(messages.length >= limit ? { promptLimit: 32 } : {}),
      },
      signal,
    )
    messages.push(...(page?.data?.data ?? []))
    next = page?.data?.cursor?.next
  }
  signal?.throwIfAborted()
  if (next && seen.has(next)) throw new Error("Session history cursor did not advance.")
  const ids = new Set(messages.map((message) => message.id))
  const items = [
    ...(legacy?.data ?? []).filter((item) => !ids.has(item.info.id)),
    ...adaptSessionMessages(
      messages.toSorted((a, b) => a.time.created - b.time.created),
      session,
    ),
  ].sort((a, b) => a.info.time.created - b.info.time.created || a.info.id.localeCompare(b.info.id))
  let parentID = ""
  items.forEach((item) => {
    if (item.info.role === "user") parentID = item.info.id
    if (item.info.role === "assistant" && !item.info.parentID) item.info.parentID = parentID
  })
  const cursor = new URLSearchParams()
  const legacyCursor = legacy?.response.headers.get("x-next-cursor")
  if (legacyCursor) cursor.set("legacy", legacyCursor)
  if (next) cursor.set("projected", next)
  return { items, projectedIDs: ids, cursor: cursor.size ? cursor.toString() : undefined }
}

function needsPromptParent(messages: SessionMessage[]) {
  // Compaction and synthetic messages also project into assistant turns. A
  // partial refresh must load their preceding prompt before replacing parents.
  const oldest = messages.findLast(
    (item) =>
      ["user", "assistant", "compaction", "synthetic", "shell"].includes(item.type) && !isHiddenWorkflowInput(item),
  )
  return (
    oldest?.type === "assistant" ||
    oldest?.type === "compaction" ||
    (oldest?.type === "synthetic" && oldest.metadata?.displayRole !== "user")
  )
}

async function projectedPage(
  client: StodexClient,
  params: Parameters<StodexClient["v2"]["session"]["messages"]>[0],
  signal?: AbortSignal,
) {
  const result = await client.v2.session.messages(params, { throwOnError: false, signal })
  if (!result.error) return result
  if (result.response?.status === 404 && result.error._tag === "SessionNotFoundError") return
  throw result.error
}
