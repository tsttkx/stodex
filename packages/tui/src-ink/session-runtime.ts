import type { StodexClient } from "@stodex-ai/sdk/v2"

/** Switching views keeps sessions alive; only a confirmed TUI exit closes them. */
export function createSessionRuntime(client: StodexClient, closeSession?: (sessionID: string) => Promise<void>) {
  const opened = new Map<string, Promise<void>>()
  let closing: Promise<void> | undefined
  return {
    adopt(sessionID: string, pending = Promise.resolve()) {
      if (closing) throw new Error("Session runtime is closing")
      if (opened.has(sessionID)) return
      const operation = pending.catch((error: unknown) => {
        if (opened.get(sessionID) === operation) opened.delete(sessionID)
        throw error
      })
      void operation.catch(() => undefined)
      opened.set(sessionID, operation)
    },
    open(sessionID: string) {
      if (closing) return Promise.reject(new Error("Session runtime is closing"))
      const existing = opened.get(sessionID)
      if (existing) return existing
      const pending = client.v2.session
        .openRuntime({ sessionID }, { throwOnError: true })
        .then(() => undefined)
        .catch((error: unknown) => {
          opened.delete(sessionID)
          throw error
        })
      opened.set(sessionID, pending)
      return pending
    },
    close() {
      if (closing) return closing
      closing = Promise.allSettled(
        [...opened].map(async ([sessionID, pending]) => {
          // A failed open must not trap a requested exit. Hosted sessions still
          // release this terminal's lease after that attempt has settled.
          const ready = await pending.then(() => true, () => false)
          if (!ready && closeSession) opened.set(sessionID, pending)
          if (closeSession) await closeSession(sessionID)
          if (!closeSession && ready) await client.v2.session.closeRuntime({ sessionID }, { throwOnError: true })
          opened.delete(sessionID)
        }),
      )
        .then((results) => {
          const failed = results.find((result) => result.status === "rejected")
          if (failed?.status === "rejected") throw failed.reason
        })
        .finally(() => {
          closing = undefined
        })
      return closing
    },
  }
}
