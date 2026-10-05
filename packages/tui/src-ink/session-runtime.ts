import type { OpencodeClient } from "@opencode-ai/sdk/v2"

/** Switching views keeps sessions alive; only a confirmed TUI exit closes them. */
export function createSessionRuntime(client: OpencodeClient, closeSession?: (sessionID: string) => Promise<void>) {
  const opened = new Map<string, Promise<void>>()
  let closing: Promise<void> | undefined
  return {
    adopt(sessionID: string) {
      if (closing) throw new Error("Session runtime is closing")
      if (!opened.has(sessionID)) opened.set(sessionID, Promise.resolve())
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
          await pending
          if (closeSession) await closeSession(sessionID)
          if (!closeSession) await client.v2.session.closeRuntime({ sessionID }, { throwOnError: true })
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
