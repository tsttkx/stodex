import type { FileContent } from "@stodex-ai/sdk/v2"

// A library route and its nested viewers can mount separate file providers.
// Share only pending reads on the same server, never completed file contents.
type Result = { data?: FileContent }
const pending = new WeakMap<object, Map<string, Promise<Result>>>()

export function readLibraryUpload(server: object, key: string, read: () => Promise<Result>) {
  const reads = pending.get(server) ?? new Map<string, Promise<Result>>()
  const existing = reads.get(key)
  if (existing) return existing
  const result = Promise.resolve().then(read).finally(() => reads.delete(key))
  reads.set(key, result)
  pending.set(server, reads)
  return result
}
