import { base64Encode } from "@stodex-ai/core/util/encode"
import { normalizeServerUrl, ServerConnection } from "@/context/server"
import { decode64 } from "@/utils/base64"

export function sessionHref(server: ServerConnection.Key, sessionID: string) {
  return `/server/${base64Encode(server)}/session/${sessionID}`
}

export function webDraftHref(server: ServerConnection.Key, directory: string) {
  return `/new-session?serverKey=${base64Encode(server)}&directory=${encodeURIComponent(directory)}`
}

export function legacySessionHref(directory: string, sessionID: string) {
  return `/${base64Encode(directory)}/session/${sessionID}`
}

export function parseServerKey(segment: string | undefined) {
  const key = decode64(segment)
  if (!key || base64Encode(key) !== segment) return
  return ServerConnection.Key.make(key)
}

export function requireServerKey(segment: string | undefined) {
  const key = parseServerKey(segment)
  if (!key) throw new Error("Invalid server route")
  return key
}

export function isHttpServerKey(key: string | undefined) {
  if (!key || !/^https?:\/\//.test(key) || normalizeServerUrl(key) !== key || !URL.canParse(key)) return false
  const url = new URL(key)
  return (
    (url.protocol === "http:" || url.protocol === "https:") &&
    !url.username &&
    !url.password &&
    !url.search &&
    !url.hash
  )
}

export function legacySessionServer(
  tabs: readonly { type: "session"; server: ServerConnection.Key; sessionId: string }[],
  sessionID: string,
  active: ServerConnection.Key,
) {
  const matches = tabs.filter((tab) => tab.sessionId === sessionID)
  return matches.find((tab) => tab.server === active)?.server ?? (matches.length === 1 ? matches[0]?.server : active)
}

type SessionParent = { id: string; parentID?: string }

export async function rootSession<T extends SessionParent>(session: T, get: (sessionID: string) => Promise<T>) {
  const seen = new Set([session.id])
  let current = session
  while (current.parentID) {
    if (seen.has(current.parentID)) throw new Error(`Session parent cycle: ${current.parentID}`)
    seen.add(current.parentID)
    current = await get(current.parentID)
  }
  return current
}
