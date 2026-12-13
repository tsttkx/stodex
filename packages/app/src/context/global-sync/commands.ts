import type { Command } from "@stodex-ai/sdk/v2/client"
import { pathKey } from "@/utils/path-key"

export function createCommandRefresh<T extends object>(input: {
  stores: () => Readonly<Record<string, T>>
  read: (directory: string, signal: AbortSignal) => Promise<Command[]>
  apply: (store: T, commands: Command[]) => void
}) {
  const lifetime = new AbortController()
  const revisions = new WeakMap<T, number>()

  return {
    async refresh(options: { directory?: string; signal?: AbortSignal } = {}) {
      const signal = options.signal ? AbortSignal.any([options.signal, lifetime.signal]) : lifetime.signal
      signal.throwIfAborted()
      const selected = options.directory === undefined ? undefined : pathKey(options.directory)
      const results = await Promise.allSettled(Object.entries(input.stores())
        .filter(([directory]) => selected === undefined || directory === selected)
        .map(async ([directory, store]) => {
          const revision = (revisions.get(store) ?? 0) + 1
          revisions.set(store, revision)
          const commands = await input.read(directory, signal)
          signal.throwIfAborted()
          // A global setting can resolve differently in every project. Never copy
          // the global list, revive an evicted store, or overwrite a newer refresh.
          if (input.stores()[directory] !== store || revisions.get(store) !== revision) return
          input.apply(store, commands)
        }))
      const failure = results.find((result) => result.status === "rejected")
      if (failure?.status === "rejected") throw failure.reason
    },
    dispose: () => lifetime.abort(),
  }
}
