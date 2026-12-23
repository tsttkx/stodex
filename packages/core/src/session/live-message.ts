import { Effect } from "effect"
import type { SessionMessage } from "./message"
import type { SessionSchema } from "./schema"

type Reader = (messageID: SessionMessage.ID) => Effect.Effect<SessionMessage.Assistant | undefined>

// Only callbacks for already-running provider turns live here. Reads never
// resolve a Location or create a Runner, and text stays in the publisher.
const readers = new Map<SessionSchema.ID, Reader>()
const steering = new Map<SessionSchema.ID, (sequence: number) => void>()

// Register before reading the promotion cutoff. An input can arrive while
// preparing the request, or its admission callback can race its own promotion.
export const watchSteers = (sessionID: SessionSchema.ID) =>
  Effect.acquireRelease(
    Effect.sync(() => {
      let latest = 0
      let notify: (() => void) | undefined
      const receive = (sequence: number) => {
        latest = Math.max(sequence, latest)
        notify?.()
      }
      steering.set(sessionID, receive)
      return {
        listen(after: number, request: () => void) {
          notify = () => {
            if (latest > after) request()
          }
          notify()
        },
        close() {
          if (steering.get(sessionID) === receive) steering.delete(sessionID)
        },
      }
    }),
    (watch) => Effect.sync(watch.close),
  )

export function steer(sessionID: SessionSchema.ID, sequence: number) {
  steering.get(sessionID)?.(sequence)
}

export function register(sessionID: SessionSchema.ID, read: Reader) {
  readers.set(sessionID, read)
  return () => {
    if (readers.get(sessionID) === read) readers.delete(sessionID)
  }
}

export const read = (sessionID: SessionSchema.ID, messageID: SessionMessage.ID) =>
  Effect.suspend(() => readers.get(sessionID)?.(messageID) ?? Effect.succeed(undefined))

export * as SessionLiveMessage from "./live-message"
