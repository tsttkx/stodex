import type { Event, VcsInfo } from "@opencode-ai/sdk/v2/client"
import { retry } from "@opencode-ai/core/util/retry"
import { directoryKey } from "./utils"

export function refreshesVcs(event: Event) {
  if (event.type === "vcs.branch.updated") return true
  if (event.type !== "file.watcher.updated") return false
  // Linked worktrees publish metadata from their common Git directory, which
  // need not be inside this workspace or named .git.
  const file = event.properties.file.replaceAll("\\", "/")
  if (file.endsWith(".lock")) return false
  return /(?:^|\/)(?:HEAD|config|config\.worktree|packed-refs|refs(?:\/(?:heads|remotes)(?:\/.*)?)?)$/.test(file)
}

export function createVcsRefresh(input: {
  read: (directory: string, signal: AbortSignal) => Promise<VcsInfo | undefined>
  apply: (directory: string, value: VcsInfo | undefined) => void
}) {
  type Entry = {
    revision: number
    readRevision: number
    abort: AbortController
    pending?: Promise<void>
    timer?: ReturnType<typeof setTimeout>
  }
  const entries = new Map<string, Entry>()
  let disposed = false

  const entryFor = (key: string) => {
    const current = entries.get(key)
    if (current) return current
    const entry: Entry = { revision: 0, readRevision: 0, abort: new AbortController() }
    entries.set(key, entry)
    return entry
  }

  function run(key: string, directory: string, entry: Entry): Promise<void> {
    if (entry.pending) return entry.pending
    if (entry.timer) clearTimeout(entry.timer)
    entry.timer = undefined
    const current = () => !disposed && entries.get(key) === entry
    entry.pending = Promise.resolve()
      .then(async () => {
        while (current()) {
          const revision = entry.revision
          entry.readRevision = revision
          const result = await retry(() => {
            entry.abort.signal.throwIfAborted()
            return input.read(directory, entry.abort.signal)
          }).then(
            (value) => ({ ok: true as const, value }),
            (error: unknown) => ({ ok: false as const, error }),
          )
          if (!current()) return
          // An event received during bootstrap or another read invalidates that
          // snapshot before it can overwrite either the store or persisted cache.
          if (revision !== entry.revision) continue
          if (!result.ok) throw result.error
          input.apply(directory, result.value)
          return
        }
      })
      .finally(() => {
        entry.pending = undefined
        if (current() && entry.readRevision !== entry.revision) schedule(key, directory, entry)
      })
    return entry.pending
  }

  function schedule(key: string, directory: string, entry: Entry) {
    if (entry.pending || entry.timer) return
    entry.timer = setTimeout(() => {
      entry.timer = undefined
      void run(key, directory, entry).catch((error) => console.error("Failed to refresh VCS", error))
    }, 100)
  }

  const clear = (directory: string) => {
    const key = directoryKey(directory)
    const entry = entries.get(key)
    if (!entry) return
    entries.delete(key)
    if (entry.timer) clearTimeout(entry.timer)
    entry.abort.abort()
  }

  return {
    load(directory: string) {
      if (disposed) return Promise.resolve()
      const key = directoryKey(directory)
      const entry = entryFor(key)
      entry.revision++
      return run(key, directory, entry)
    },
    push(directory: string) {
      if (disposed) return
      const key = directoryKey(directory)
      const entry = entryFor(key)
      entry.revision++
      schedule(key, directory, entry)
    },
    clear,
    dispose() {
      disposed = true
      for (const key of entries.keys()) clear(key)
    },
  }
}
