import { SessionHost } from "@/cli/session-host"
import { SessionSchema } from "@stodex-ai/core/session/schema"
import { IncomingMessage } from "node:http"

const clients = new Map<string, number>()

export function count(host?: string) {
  if (host === undefined) return Array.from(clients.values()).reduce((total, count) => total + count, 0)
  return clients.get(host) ?? 0
}

/** The SSE body owns presence, so closing a tab releases it without a browser timer. */
export async function attach(host: string, source?: object) {
  const sessionID = process.env.STODEX_HOST_SESSION_ID
  const lease = sessionID ? await SessionHost.attach(SessionSchema.ID.make(sessionID)) : undefined
  clients.set(host, count(host) + 1)
  let released = false
  const release = async () => {
    if (released) return
    released = true
    if (source instanceof IncomingMessage) source.socket.off("close", disconnected)
    if (source instanceof Request) source.signal.removeEventListener("abort", disconnected)
    const remaining = count(host) - 1
    if (remaining > 0) clients.set(host, remaining)
    else clients.delete(host)
    await lease?.release()
  }
  const disconnected = () => {
    void release().catch(() => undefined)
  }
  // A transport close can precede the Effect response scope's finalizer.
  if (source instanceof IncomingMessage) {
    source.socket.once("close", disconnected)
    if (source.socket.destroyed) await release()
  }
  if (source instanceof Request) {
    source.signal.addEventListener("abort", disconnected, { once: true })
    if (source.signal.aborted) await release()
  }
  return release
}

export * as WebConnection from "./web-connection"
