import type { DynamicWorkflowRunProgress, StodexClient, WorkbenchSummary } from "@stodex-ai/sdk/v2"
import { useQuery, useQueryClient } from "@tanstack/solid-query"
import { createContext, createEffect, createMemo, onCleanup, useContext, type Accessor } from "solid-js"
import { createStore } from "solid-js/store"
import type { DirectorySDK } from "@/context/sdk"
import type { ServerSDK } from "@/context/server-sdk"
import { Persist, persisted } from "@/utils/persist"
import { conversationCanvasScope } from "./canvas-scope"

export function canvasItemsKey(sdk: Pick<DirectorySDK, "scope">) {
  return [sdk.scope, "canvas-workflow-items"] as const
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

export function createCanvasActivity(sdk: DirectorySDK, server: ServerSDK, sessionID: Accessor<string | undefined>) {
  const cache = useQueryClient()
  const items = useQuery(() => ({
    queryKey: canvasItemsKey(sdk),
    queryFn: ({ signal }) => loadCanvasItems(sdk.client, signal),
    staleTime: 10_000,
    retry: false,
  }))
  // The conversation reads this optional activity while rendering its own messages.
  // Reading a pending Solid Query resource would suspend the entire transcript.
  const itemList = createMemo(() => items.isSuccess ? items.data : [])
  const runs = useQuery(() => {
    // The items and runs load independently. Track the first item in the options
    // accessor so an initially empty run list starts polling as soon as it can run.
    const idleInterval = itemList().length ? 6000 : false
    return {
      queryKey: [sdk.scope, sdk.directory, "canvas-workflow-runs"],
      queryFn: async ({ signal }) =>
        (await sdk.client.workbench.runs({}, { signal, throwOnError: true })).data.runs,
      staleTime: 1000,
      refetchInterval: (query) => query.state.data?.some(ongoing) ? 1000 : idleInterval,
      retry: false,
    }
  })
  const [seen, setSeen, , localReady] = persisted(
    Persist.serverWorkspace(sdk.scope, sdk.directory, "canvas-workflow-seen"),
    createStore<{ values: string[] }>({ values: [] }),
  )
  const [templates, setTemplates, , sharedReady] = persisted(
    Persist.serverGlobal(sdk.scope, "canvas-template-seen"),
    createStore<{ values: string[] }>({ values: [] }),
  )
  createEffect(() => {
    if (!localReady() || !sharedReady()) return
    const previous = seen.values.filter(key => key.includes("@") && !templates.values.includes(key))
    if (previous.length) setTemplates("values", values => [...values, ...previous])
  })
  const templateKeys = createMemo(() => new Set(templates.values))
  const seenKeys = createMemo(() => new Set(seen.values))
  const mark = (key: string) => {
    if (!seenKeys().has(key)) setSeen("values", (keys) => [...keys, key])
  }
  const scope = createMemo(() => conversationCanvasScope(itemList(), runs.isSuccess ? runs.data : [], sessionID()))
  const runList = createMemo(() => scope().runs)
  const drafts = createMemo(() => scope().items.filter(isUnpublished))
  const running = createMemo(() => runList().filter(ongoing))
  const finished = createMemo(() => runList().filter((run) => !ongoing(run)))
  const itemUnread = (item: WorkbenchSummary) => !templateKeys().has(unreadKey(item)) && !seenKeys().has(unreadKey(item))
  const runUnread = (run: DynamicWorkflowRunProgress) => !ongoing(run) && !seenKeys().has(run.runId)
  const count = createMemo(() => new Set([
    ...drafts().map((item) => item.id),
    ...running().flatMap((run) => run.canvas ? [run.canvas.itemID] : []),
  ]).size)
  const unread = createMemo(() => scope().items.some(itemUnread) || finished().some(runUnread))

  createEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined
    let localChange = false
    const stop = server.event.listen((event) => {
      if (event.details.type !== "file.watcher.updated") return
      const file = event.details.properties.file.replaceAll("\\", "/")
      if (!file.includes("/.stodex/workspace/")) return
      const shared = file.includes("/workbench/.stodex/workspace/items/")
      if (!shared && event.name !== sdk.directory) return
      localChange ||= !shared
      clearTimeout(timer)
      timer = setTimeout(() => {
        void cache.invalidateQueries({ queryKey: canvasItemsKey(sdk) })
        if (localChange) void runs.refetch()
        localChange = false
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
    items: () => scope().items,
    runs: runList,
    count,
    unread,
    itemUnread,
    runUnread,
    markItem: (item: WorkbenchSummary) => {
      const key = unreadKey(item)
      if (!templateKeys().has(key)) setTemplates("values", values => [...values, key])
    },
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
