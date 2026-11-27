import { expect, test } from "bun:test"
import { QueryClient, QueryObserver } from "@tanstack/solid-query"
import { ServerScope } from "@/utils/server-scope"
import { createProviderQueryRefresh } from "./provider-queries"

test("a save refreshes the global and visible catalogs, then reloads a stale project on entry", async () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } } })
  const refresh = createProviderQueryRefresh(client, ServerScope.local)
  const reads: string[] = []
  const records = { models: ["removed"] }
  const observers = ["global", "/front", "/back", "/foreign"].map((label) => {
    const options = {
      queryKey: [label === "/foreign" ? "foreign" : ServerScope.local, label === "global" ? null : label, "providers"],
      queryFn: async () => {
        reads.push(label)
        return [...records.models]
      },
    }
    client.setQueryData(options.queryKey, [...records.models])
    const observer = new QueryObserver(client, options)
    return observer.subscribe(() => {})
  })
  const stop = refresh.observe("/front")
  const secondReader = refresh.observe("/front")
  secondReader()
  records.models = ["added"]
  await refresh.invalidate()
  expect(reads.toSorted()).toEqual(["/front", "global"])
  expect(client.getQueryData<string[]>([ServerScope.local, "/front", "providers"])).toEqual(["added"])
  const back = [ServerScope.local, "/back", "providers"]
  expect(client.getQueryState(back)?.isInvalidated).toBe(true)
  expect(client.getQueryState(["foreign", "/foreign", "providers"])?.isInvalidated).toBe(false)
  stop()
  const leave = refresh.observe("/back")
  await new Promise<void>((resolve) => {
    if (!client.getQueryState(back)?.isInvalidated) return resolve()
    const unsubscribe = client.getQueryCache().subscribe(() => {
      if (client.getQueryState(back)?.isInvalidated) return
      unsubscribe()
      resolve()
    })
  })
  expect(client.getQueryData<string[]>(back)).toEqual(["added"])
  expect(reads).toHaveLength(3)
  await refresh.invalidate()
  expect(reads.slice(3).toSorted()).toEqual(["/back", "global"])
  leave()
  for (const unsubscribe of observers) unsubscribe()
  client.clear()
})

test("an old in-flight response cannot restore a model removed by a later save", async () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } })
  const refresh = createProviderQueryRefresh(client, ServerScope.local)
  const pending = Promise.withResolvers<string[]>()
  const requests: AbortSignal[] = []
  const key = [ServerScope.local, null, "providers"]
  const observer = new QueryObserver(client, {
    queryKey: key,
    queryFn: ({ signal }) => {
      requests.push(signal)
      return requests.length === 1 ? pending.promise : Promise.resolve(["current"])
    },
  })
  const stop = observer.subscribe(() => {})
  await refresh.invalidate()
  expect(requests).toHaveLength(2)
  expect(requests[0].aborted).toBe(true)
  pending.resolve(["removed"])
  await pending.promise
  expect(client.getQueryData<string[]>(key)).toEqual(["current"])
  stop()
  client.clear()
})
