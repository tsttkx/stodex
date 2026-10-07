import type { Session, SessionV2Info, StodexClient } from "@stodex-ai/sdk/v2/client"

// The legacy list cursor contains only updated time and can skip ties. Native
// listing reads the same table with a (created time, ID) cursor, including archives.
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
