import type { Session, SessionV2Info, StodexClient } from "@stodex-ai/sdk/v2/client"

// New Web hosts expose a lightweight list with an (updated time, ID) cursor.
// Older hosts only include a timestamp. Use the native tuple cursor for those hosts.
export async function loadCompactStatsSessions(
  server: Parameters<typeof loadWebStatsSessions>[0],
  signal: AbortSignal,
) {
  const sessions = new Map<string, Session>()
  let cursor: { cursor: number; cursorID: string } | undefined
  do {
    const page = await server.client.experimental.session.list(
      { roots: true, archived: true, hasConversation: "true", limit: 100, ...cursor },
      { throwOnError: false, signal },
    )
    signal.throwIfAborted()
    if (page.response.status === 404 || (page.response.ok && !Array.isArray(page.data))) break
    if (!page.response.ok) throw page.error ?? new Error(page.response.statusText)
    for (const session of page.data ?? []) if (!session.parentID) sessions.set(session.id, session)
    const time = page.response.headers.get("x-next-cursor")
    if (time === null) return [...sessions.values()]
    const cursorID = page.response.headers.get("x-next-cursor-id")
    if (!cursorID) break
    const updated = Number(time)
    if (
      !Number.isFinite(updated) ||
      (cursor && (updated > cursor.cursor || (updated === cursor.cursor && cursorID >= cursor.cursorID)))
    ) {
      throw new Error("Session history cursor did not advance")
    }
    cursor = { cursor: updated, cursorID }
  } while (!signal.aborted)
  signal.throwIfAborted()
  return loadWebStatsSessions(server, signal)
}

export async function loadWebStatsSessions(
  server: { client: StodexClient; ensureDirSdkContext: (directory: string) => { client: StodexClient } },
  signal: AbortSignal,
) {
  const lifetime = new AbortController()
  const combined = AbortSignal.any([signal, lifetime.signal])
  const sessions = new Map<string, SessionV2Info>()
  const cursors = new Set<string>()
  const page = { cursor: undefined as string | undefined }
  try {
    do {
      combined.throwIfAborted()
      const result = await server.client.v2.session.list(
        page.cursor ? { limit: 100, cursor: page.cursor } : { limit: 100, order: "desc" },
        { throwOnError: true, signal: combined },
      )
      combined.throwIfAborted()
      result.data.data.forEach((session) => {
        if (!session.parentID) sessions.set(session.id, session)
      })
      const next = result.data.cursor.next
      if (next && cursors.has(next)) throw new Error("Session history cursor did not advance")
      if (next) cursors.add(next)
      page.cursor = next
    } while (page.cursor)
    const queue = [...sessions.values()]
    const result: Session[] = []
    await Promise.all(
      Array.from({ length: Math.min(3, queue.length) }, async () => {
        while (queue.length) {
          combined.throwIfAborted()
          const session = queue.shift()!
          const client = server.ensureDirSdkContext(session.location.directory).client
          const loaded = await client.session.get({ sessionID: session.id }, { throwOnError: true, signal: combined })
          combined.throwIfAborted()
          result.push(loaded.data)
        }
      }),
    )
    return result
  } finally {
    lifetime.abort()
  }
}
