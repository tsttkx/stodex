import type { DynamicWorkflowRunProgress, StodexClient, WorkbenchSummary } from "@stodex-ai/sdk/v2"
import { useQuery, useQueryClient } from "@tanstack/solid-query"
import { createContext, createEffect, createMemo, onCleanup, useContext, type Accessor } from "solid-js"
import { createStore } from "solid-js/store"
import type { DirectorySDK } from "@/context/sdk"
import { Persist, persisted } from "@/utils/persist"

export function canvasItemsKey(sdk: Pick<DirectorySDK, "scope" | "directory">) {
  return [sdk.scope, sdk.directory, "canvas-workflow-items"] as const
}

export async function loadCanvasItems(client: StodexClient, signal: AbortSignal) {
  const items: WorkbenchSummary[] = []
  const visited = new Set<string>()
  let cursor: string | undefined
  do {
    const { data } = await client.workbench.list({ cursor, kind: "workflow" }, { signal, throwOnError: true })
    items.push(...data.items.filter((item) => item.kind === "workflow"))
    cursor = data.cursor
    if (cursor && visited.has(cursor)) break
    if (cursor) visited.add(cursor)
  } while (cursor)
  return items
}

const isUnpublished = (item: WorkbenchSummary) => item.revision !== item.publishedRevision
const unreadKey = (value: { id: string; revision: string }) => `${value.id}@${value.revision}`

export function createCanvasActivity(sdk: DirectorySDK) {
  const cache = useQueryClient()
  const items = useQuery(() => ({
    queryKey: canvasItemsKey(sdk),
    queryFn: ({ signal }) => loadCanvasItems(sdk.client, signal),
    staleTime: 10_000,
    retry: false,
  }))
  const runs = useQuery(() => {
    // The items and runs load independently. Track the first item in the options
    // accessor so an initially empty run list starts polling as soon as it can run.
    const idleInterval = items.data?.length ? 6000 : false
    return {
      queryKey: [sdk.scope, sdk.directory, "canvas-workflow-runs"],
      queryFn: async ({ signal }) =>
        (await sdk.client.workbench.runs({}, { signal, throwOnError: true })).data.runs,
      staleTime: 1000,
      refetchInterval: (query) => query.state.data?.some(ongoing) ? 1000 : idleInterval,
      retry: false,
    }
  })
  const [seen, setSeen] = persisted(
    Persist.serverWorkspace(sdk.scope, sdk.directory, "canvas-workflow-seen"),
    createStore<{ values: string[] }>({ values: [] }),
  )
  const seenKeys = createMemo(() => new Set(seen.values))
  const mark = (key: string) => {
    if (!seenKeys().has(key)) setSeen("values", (keys) => [...keys, key])
  }
  const drafts = createMemo(() => (items.data ?? []).filter(isUnpublished))
  const running = createMemo(() => (runs.data ?? []).filter(ongoing))
  const finished = createMemo(() => (runs.data ?? []).filter((run) => !ongoing(run)))
  const itemUnread = (item: WorkbenchSummary) => !seenKeys().has(unreadKey(item))
  const runUnread = (run: DynamicWorkflowRunProgress) => !ongoing(run) && !seenKeys().has(run.runId)
  const count = createMemo(() => new Set([
    ...drafts().map((item) => item.id),
    ...running().flatMap((run) => run.canvas ? [run.canvas.itemID] : []),
  ]).size)
  const unread = createMemo(() => (items.data ?? []).some(itemUnread) || finished().some(runUnread))

  createEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined
    const stop = sdk.event.on("file.watcher.updated", (event) => {
      if (!event.properties.file.replaceAll("\\", "/").includes("/.stodex/workspace/")) return
      clearTimeout(timer)
      timer = setTimeout(() => {
        void cache.invalidateQueries({ queryKey: canvasItemsKey(sdk) })
        void runs.refetch()
      }, 120)
    })
    onCleanup(() => {
      clearTimeout(timer)
      stop()
    })
  })

  return {
    sdk,
    drafts,
    running,
    finished,
    items: () => items.data ?? [],
    runs: () => runs.data ?? [],
    count,
    unread,
    itemUnread,
    runUnread,
    markItem: (item: WorkbenchSummary) => mark(unreadKey(item)),
    markRun: (run: DynamicWorkflowRunProgress) => { if (!ongoing(run)) mark(run.runId) },
    loading: () => items.isPending || runs.isPending,
    error: () => items.isError || runs.isError,
    refresh: () => { void items.refetch(); void runs.refetch() },
  }
}

export type CanvasActivity = ReturnType<typeof createCanvasActivity>
export type CanvasActivityAccessor = Accessor<CanvasActivity | undefined>
export const CanvasActivityContext = createContext<CanvasActivityAccessor>()
export const useCanvasActivity = () => useContext(CanvasActivityContext) ?? (() => undefined)

export function ongoing(run: DynamicWorkflowRunProgress) {
  return run.status === "running"
}
