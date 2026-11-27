import type { QueryClient } from "@tanstack/solid-query"
import type { ServerScope } from "@/utils/server-scope"
import { directoryKey } from "./utils"

// A cached project keeps its query observer even after the user leaves it.
// Only visible catalog consumers need an immediate read after a global edit.
export function createProviderQueryRefresh(client: QueryClient, scope: ServerScope) {
  const readers = new Map<string, number>()
  const matches = (query: { queryKey: readonly unknown[] }) =>
    query.queryKey[0] === scope && query.queryKey[2] === "providers"

  return {
    observe(directory: string) {
      const key = directoryKey(directory)
      readers.set(key, (readers.get(key) ?? 0) + 1)
      const queryKey = [scope, key, "providers"]
      if (client.getQueryState(queryKey)?.isInvalidated) {
        void client.refetchQueries({ queryKey, exact: true }, { cancelRefetch: false })
      }
      return () => {
        const count = (readers.get(key) ?? 1) - 1
        if (count) readers.set(key, count)
        else readers.delete(key)
      }
    },
    async invalidate() {
      await client.cancelQueries({ predicate: matches })
      await client.invalidateQueries({ predicate: matches, refetchType: "none" })
      await client.refetchQueries({
        predicate: (query) => matches(query) &&
          (query.queryKey[1] === null || (typeof query.queryKey[1] === "string" && readers.has(query.queryKey[1]))),
      }, { cancelRefetch: false })
    },
  }
}
