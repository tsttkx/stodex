import type { Message, Session, SessionMessage, SessionMessagesResponse, StodexClient } from "@stodex-ai/sdk/v2/client"
import { adaptSessionMessages, isHiddenWorkflowInput } from "./session-v2-messages"

export type HistoryPageSize = number | "previous-turn"
// The server finds the nearest prompt by sequence before loading message bodies.
// A larger search window avoids serial HTTP reads in a long tool turn without
// pulling even one tool result from the turn immediately before it.
const promptPageSize = 200
const withoutDisplayProjection = new WeakSet<StodexClient>()
const withoutTailProjection = new WeakSet<StodexClient>()

export async function loadSessionV2Page(
  client: StodexClient,
  session: Session,
  limit: number,
  before?: string,
  signal?: AbortSignal,
  view: "transcript" | "prompt-index" | "previous-turn" | "tail" = "transcript",
) {
  signal?.throwIfAborted()
  const cursors = new URLSearchParams(before)
  const previousTurn = view === "previous-turn" && cursors.has("projected") && !cursors.has("legacy")
  const tail = view === "tail" && !before && limit === 2 && !session.revert && !withoutTailProjection.has(client)
  // A part-level revert needs the original block order to find its exact cutoff.
  const preview = view === "prompt-index" && !session.revert?.partID ? { assistantContent: "text" as const } : {}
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
            ...preview,
            ...(tail ? { assistantContent: "tail" as const } : {}),
            limit: Math.min(limit, 200),
            // A short viewport needs the adjoining turn, including its prompt,
            // before it needs a batch of unrelated tool results.
            ...(previousTurn || (!before && limit <= 2 && !tail) ? { promptLimit: promptPageSize } : {}),
            ...(cursors.get("projected") ? { cursor: cursors.get("projected")! } : { order: "desc" as const }),
          },
          signal,
        ),
  ])
  const messages: SessionMessage[] = [...(projected?.data?.data ?? [])]
  let next = projected?.data?.cursor?.next
  const seen = new Set<string>(cursors.has("projected") ? [cursors.get("projected")!] : [])
  const context = projected?.data?.promptContext
  // Keep the out-of-band prompt separate from the contiguous cursor window.
  // Mixed histories need both streams resolved before their parents can be linked.
  const tailRows = tail && context && next && !legacy?.data?.length && !legacy?.response.headers.get("x-next-cursor") &&
    !needsPromptParent([context]) &&
    needsPromptParent(messages) && !messages.some(message => message.id === context.id)
    ? adaptSessionMessages([context, ...messages.toReversed()], session) : undefined
  // A checklist marker and a system update can occupy both raw slots. Read
  // through them before painting, so the last actual answer remains visible.
  const tailContext = tailRows && tailRows[0]?.info.id === context?.id && tailRows[0]?.info.role === "user" &&
    tailRows.slice(1).some(row => row.parts.length || (row.info.role === "assistant" && row.info.error))
    ? context : undefined
  // A turn can span several provider messages. Include its preceding prompt so
  // the existing Web turn projection never invents a parent from another turn.
  while (next && !tailContext && ((!previousTurn && messages.length < limit) || needsPromptParent(messages) ||
    (tail && !messages.some(message => (message.type === "user" && !isHiddenWorkflowInput(message)) ||
      message.type === "shell" || (message.type === "synthetic" && message.metadata?.displayRole === "user"))))) {
    signal?.throwIfAborted()
    if (seen.has(next)) throw new Error("Session history cursor did not advance.")
    seen.add(next)
    const page = await projectedPage(
      client,
      {
        sessionID: session.id,
        ...preview,
        cursor: next,
        limit: previousTurn ? limit : messages.length < limit ? Math.min(limit - messages.length, 200) : 1,
        ...(previousTurn || messages.length >= limit ? { promptLimit: promptPageSize } : {}),
      },
      signal,
    )
    messages.push(...(page?.data?.data ?? []))
    next = page?.data?.cursor?.next
  }
  signal?.throwIfAborted()
  if (next && seen.has(next)) throw new Error("Session history cursor did not advance.")
  const ids = new Set(messages.map((message) => message.id))
  // Native pages arrive in descending transcript sequence. A queued prompt keeps
  // its earlier admission timestamp even if its turn starts after an existing reply.
  const ordered = messages.reverse()
  // The prompt rail uses text excerpts. Building complete tool previews for it
  // duplicates transcript work, especially for long browser and file results.
  // Keep the full boundary message so a revert at a non-text part still cuts it correctly.
  const native = tailContext && tailRows ? tailRows : adaptSessionMessages(view === "prompt-index" ? ordered.map((message) =>
    message.type === "assistant" && message.id !== session.revert?.messageID
      ? { ...message, content: message.content.filter((part) => part.type === "text") }
      : message,
  ) : ordered, session)
  linkReplies(native)
  const items = [
    ...(legacy?.data ?? []).filter((item) => !ids.has(item.info.id)),
    ...native,
  ].sort((a, b) => a.info.time.created - b.info.time.created || a.info.id.localeCompare(b.info.id))
  linkReplies(items)
  const cursor = new URLSearchParams()
  const legacyCursor = legacy?.response.headers.get("x-next-cursor")
  if (legacyCursor) cursor.set("legacy", legacyCursor)
  if (next) cursor.set("projected", next)
  return {
    items, projectedIDs: tailContext ? new Set([...ids, tailContext.id]) : ids,
    tailContext: tailContext?.id, cursor: cursor.size ? cursor.toString() : undefined,
    windows: [
      { newestFirst: (legacy?.data ?? []).map(item => item.info.id).reverse(), more: !!legacyCursor },
      { newestFirst: [...ids], more: !!next },
    ],
  }
}

function linkReplies(items: readonly { info: Message }[]) {
  let parentID = ""
  for (const item of items) {
    if (item.info.role === "user") parentID = item.info.id
    if (item.info.role === "assistant" && !item.info.parentID) item.info.parentID = parentID
  }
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
    // A queued receipt can be promoted after an answer with a later creation
    // timestamp. Read through its human prompt before replacing the visible head.
    (oldest?.type === "user" && oldest.id.startsWith("msg_workflow_notification_")) ||
    (oldest?.type === "synthetic" && oldest.metadata?.displayRole !== "user")
  )
}

async function projectedPage(
  client: StodexClient,
  params: Parameters<StodexClient["v2"]["session"]["messages"]>[0],
  signal?: AbortSignal,
): Promise<Awaited<ReturnType<StodexClient["v2"]["session"]["messages"]>> | undefined> {
  const read = (query: typeof params) => client.v2.session.messages(query, { throwOnError: false, signal })
  if (params.assistantContent === "tail") {
    const result = await read(params)
    if (!result.error && result.data && restoreImageCopies(result.data)) return result
    if (result.error && result.response.status !== 400) {
      if (result.response.status === 404 && result.error._tag === "SessionNotFoundError") return
      throw result.error
    }
    signal?.throwIfAborted()
    const fallback = await projectedPage(client, { ...params, assistantContent: undefined, promptLimit: promptPageSize }, signal)
    if (result.response.status === 400 && fallback) withoutTailProjection.add(client)
    return fallback
  }
  const display = !params.assistantContent && !withoutDisplayProjection.has(client)
  let result = await read(display ? { ...params, assistantContent: "display" } : params)
  if (display && (result.response?.status === 400 || (result.data && !restoreImageCopies(result.data)))) {
    signal?.throwIfAborted()
    const rejected = result.response.status === 400
    result = await read(params)
    // An invalid cursor can also produce a 400. Only a successful ordinary read
    // confirms that the host rejected the newer representation.
    if (rejected && !result.error) withoutDisplayProjection.add(client)
  }
  if (!result.error) return result
  if (result.response?.status === 404 && result.error._tag === "SessionNotFoundError") return
  throw result.error
}

function restoreImageCopies(page: SessionMessagesResponse) {
  if (!page.imageCopies?.length) return true
  const messages = new Map(page.data.map(message => [message.id, message]))
  for (const ref of page.imageCopies) {
    const message = messages.get(ref.messageID)
    const block = message?.type === "assistant" ? message.content[ref.block] : undefined
    if (block?.type !== "tool" || block.name.toLowerCase() !== "read" || block.state.status === "pending") return false
    const target = block.state.structured
    const source = block.state.content[ref.file]
    if (target.encoding !== "base64" || source?.type !== "file" || source.mime !== target.mime) return false
    const prefix = `data:${source.mime};base64,`
    if (!source.uri.startsWith(prefix) || (target.content !== undefined && target.content !== "")) return false
    target.content = source.uri.slice(prefix.length)
  }
  return true
}
