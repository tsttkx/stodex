import type { Session } from "@stodex-ai/sdk/v2"
import { rootSession } from "./session-route"

/** Recover only persisted parent/copy provenance, never the last unrelated tab. */
export async function webAgentMain(sessionID: string, resolve: (id: string) => Promise<Session>) {
  const seen = new Set<string>()
  let current = await resolve(sessionID)
  while (true) {
    const root = await rootSession(current, resolve)
    if (seen.has(root.id)) throw new Error(`Session copy cycle: ${root.id}`)
    seen.add(root.id)
    const background = root.metadata?.agentView
    if (
      !background ||
      typeof background !== "object" ||
      !("background" in background) ||
      background.background !== true
    )
      return root
    const copied = root.metadata?.copiedSession
    if (!copied || typeof copied !== "object" || !("source" in copied) || typeof copied.source !== "string") return
    current = await resolve(copied.source)
  }
}
