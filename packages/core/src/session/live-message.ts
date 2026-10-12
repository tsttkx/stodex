import { Effect } from "effect"
import type { SessionMessage } from "./message"
import type { SessionSchema } from "./schema"

type Reader = (messageID: SessionMessage.ID) => Effect.Effect<SessionMessage.Assistant | undefined>

// Only callbacks for already-running provider turns live here. Reads never
// resolve a Location or create a Runner, and text stays in the publisher.
const readers = new Map<SessionSchema.ID, Reader>()

export function register(sessionID: SessionSchema.ID, read: Reader) {
  readers.set(sessionID, read)
  return () => {
    if (readers.get(sessionID) === read) readers.delete(sessionID)
  }
}

export const read = (sessionID: SessionSchema.ID, messageID: SessionMessage.ID) =>
  Effect.suspend(() => readers.get(sessionID)?.(messageID) ?? Effect.succeed(undefined))

export * as SessionLiveMessage from "./live-message"
