import { partTextKey } from "@stodex-ai/session-ui/message-part-text"
import { Binary } from "@stodex-ai/core/util/binary"
import { retry } from "@stodex-ai/core/util/retry"
import type {
  Message,
  StodexClient,
  Part,
  PermissionRequest,
  QuestionRequest,
  Session,
  SessionStatus,
  SnapshotFileDiff,
  Todo,
} from "@stodex-ai/sdk/v2/client"
import { batch, untrack } from "solid-js"
import { createStore, produce, reconcile, unwrap } from "solid-js/store"
import { isDeepEqual } from "remeda"
import { diffs as cleanDiffs, message as cleanMessage } from "@/utils/diffs"
import { sessionNotFoundError } from "@/utils/server-errors"
import { rootSession } from "@/utils/session-route"
import { dropSessionCaches, pickSessionCacheEvictions, SESSION_CACHE_LIMIT } from "./global-sync/session-cache"
import { loadSessionV2Page, type HistoryPageSize } from "./session-v2-history"
import { createSessionV2Events } from "./session-v2-events"
import { adaptSessionMessages } from "./session-v2-messages"
import { updateWebCompaction, webCompaction, type WebCompactionEvent, type WebCompactionProgress } from "../utils/web-compaction"
import { createSessionRequests } from "./session-requests"

const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0)
const cmpMessage = (a: Message, b: Message) => a.time.created - b.time.created || cmp(a.id, b.id)
const SKIP_PARTS = new Set(["patch", "step-start", "step-finish"])
const initialMessagePageSize = 2
const historyMessagePageSize = 200
const sessionInfoLimit = 2_048
const emptyIDs: ReadonlySet<string> = new Set()
type StreamPart = { pending: Map<number, string>; refreshing: boolean }

type OptimisticItem = {
  message: Message
  parts: Part[]
  confirmedParts?: Part[]
  confirmedMessage?: boolean
}

type MessagePage = {
  session: Message[]
  part: { id: string; part: Part[] }[]
  cursor?: string
  complete: boolean
  tailContext?: string
  windows: { newestFirst: string[]; more: boolean }[]
}

// Most markers describe the current HTTP attempt; deltaParts persists non-durable stream state across retries.
type MessageLoadState = {
  touchedMessages: Set<string>
  removedMessages: Set<string>
  retainedMessages: Set<string>
  touchedParts: Map<string, Set<string>>
  deltaParts: Map<string, Set<string>>
  carriedDeltaParts: Map<string, Set<string>>
  removedParts: Map<string, Set<string>>
  optimisticParts: Map<string, Set<string>>
  orphanParents: Set<string>
  clearedMessageParts: Set<string>
}

type MessageLoadBaseline = Pick<
  MessageLoadState,
  "touchedMessages" | "retainedMessages" | "touchedParts" | "clearedMessageParts"
>

function mergeOptimisticPage(page: MessagePage, items: OptimisticItem[]) {
  if (items.length === 0) return { ...page, observed: [] as { messageID: string; parts: Part[] }[] }
  const session = [...page.session]
  const part = new Map(page.part.map((item) => [item.id, item.part]))
  const observed: { messageID: string; parts: Part[] }[] = []
  for (const item of items) {
    const result = Binary.search(session, item.message.id, (message) => message.id)
    if (!result.found) session.splice(result.index, 0, item.message)
    const current = part.get(item.message.id)
    const confirmed = result.found
      ? item.parts.filter((part) => Binary.search(current ?? [], part.id, (value) => value.id).found)
      : []
    if (result.found) observed.push({ messageID: item.message.id, parts: confirmed })
    part.set(
      item.message.id,
      merge(
        result.found ? (current ?? []) : merge(item.confirmedParts ?? [], current ?? []),
        item.parts.filter((part) => !confirmed.includes(part)),
      ),
    )
  }
  return {
    ...page,
    session,
    part: [...part.entries()].sort((a, b) => cmp(a[0], b[0])).map(([id, parts]) => ({ id, part: parts })),
    observed,
  }
}

function runInflight(map: Map<string, Promise<void>>, key: string, task: () => Promise<void>) {
  const pending = map.get(key)
  if (pending) return pending
  const promise = task().finally(() => {
    if (map.get(key) === promise) map.delete(key)
  })
  map.set(key, promise)
  return promise
}

function merge<T extends { id: string }>(a: readonly T[], b: readonly T[]) {
  const items = new Map(a.map((item) => [item.id, item] as const))
  for (const item of b) items.set(item.id, item)
  return [...items.values()].sort((x, y) => cmp(x.id, y.id))
}

function reconcileFetched<T extends { id: string }>(
  fetched: T[],
  current: readonly T[],
  options: {
    touched?: ReadonlySet<string>
    retained?: ReadonlySet<string>
    preserveUnfetched?: boolean | ((item: T) => boolean)
  } = {},
) {
  const result = new Map(fetched.map((item) => [item.id, item]))
  const live = new Map(current.map((item) => [item.id, item]))
  if (options.preserveUnfetched) {
    for (const item of current) {
      if (!result.has(item.id) && (options.preserveUnfetched === true || options.preserveUnfetched(item)))
        result.set(item.id, item)
    }
  }
  for (const id of options.retained ?? emptyIDs) {
    if (result.has(id)) continue
    const item = live.get(id)
    if (item) result.set(id, item)
  }
  // Events observed while the request is pending are the freshest client state for those identities.
  for (const id of options.touched ?? emptyIDs) {
    const item = live.get(id)
    if (item) result.set(id, item)
    if (!item) result.delete(id)
  }
  return [...result.values()].sort((a, b) => cmp(a.id, b.id))
}

export function createServerSession(
  client: StodexClient,
  options?: {
    retry?: typeof retry
    v2?: boolean
    observe?: (sessionID: string, messageID: string, decided?: boolean) => void
    onSession?: (session: Session) => void
  },
) {
  const [data, setData] = createStore({
    info: {} as Record<string, Session | undefined>,
    session_status: {} as Record<string, SessionStatus>,
    session_compaction: {} as Record<string, WebCompactionProgress | undefined>,
    session_diff: {} as Record<string, SnapshotFileDiff[]>,
    todo: {} as Record<string, Todo[]>,
    permission: {} as Record<string, PermissionRequest[]>,
    question: {} as Record<string, QuestionRequest[]>,
    message: {} as Record<string, Message[]>,
    part: {} as Record<string, Part[]>,
    part_order: {} as Record<string, string[]>,
    part_text_accum_delta: {} as Record<string, string>,
    session_working(id: string) {
      return (this.session_status[id]?.type ?? "idle") !== "idle"
    },
  })
  const requests = new Map<string, { promise: Promise<Session>; update: { received: boolean } }>()
  const statusVersions = new Map<string, number>()
  const statusReads = new Map<string, Promise<void>>()
  const hydratedReverts = new WeakMap<Session, string>()
  const inflight = new Map<string, Promise<void>>()
  const forcedSync = new Map<
    string,
    {
      phase: "waiting" | "reading"
      again: boolean
      limit: number
      promise: Promise<void>
    }
  >()
  const messageRequests = new Map<string, Promise<void>>()
  const queuedHeads = new Map<string, Promise<void>>()
  const inflightDiff = new Map<string, Promise<void>>()
  const inflightTodo = new Map<string, Promise<void>>()
  const optimistic = new Map<string, Map<string, OptimisticItem>>()
  const messageLoads = new Map<string, MessageLoadState>()
  const pendingParts = new Map<string, Map<string, Set<string>>>()
  const orphanParts = new Map<string, Set<string>>()
  const removedMessages = new Map<string, Set<string>>()
  const deltaBases = new Map<string, { base: string; sessionID: string }>()
  const streamFragments = new Map<string, Map<string, StreamPart>>()
  const provisionalMessages = new Map<string, string>()
  const forgetStreamPart = (messageID: string, partID: string) => {
    const parts = streamFragments.get(messageID)
    parts?.delete(partID)
    if (!parts?.size) streamFragments.delete(messageID)
  }
  const mergeStreamText = (text: string, pending: Map<number, string>) => {
    let result = text
    for (const [offset, delta] of [...pending].sort((a, b) => a[0] - b[0])) {
      if (offset > result.length) break
      // Offsets count UTF-16 code units, just like the publisher and String.slice.
      result += delta.slice(Math.max(0, result.length - offset))
      pending.delete(offset)
    }
    return result
  }
  const refreshes = new Map<string, { again: boolean; promise: Promise<void> }>()
  const deleteMessageParts = (
    cache: {
      part: Record<string, Part[] | undefined>
      part_text_accum_delta: Record<string, string | undefined>
      part_order?: Record<string, string[]>
    },
    messageID: string,
  ) => {
    for (const part of cache.part[messageID] ?? []) {
      delete cache.part_text_accum_delta[partTextKey(part)]
      deltaBases.delete(partTextKey(part))
    }
    delete cache.part[messageID]
    provisionalMessages.delete(messageID)
    streamFragments.delete(messageID)
    if (cache.part_order) delete cache.part_order[messageID]
  }
  const seen = new Set<string>()
  const infoSeen = new Set<string>()
  const pinned = new Map<string, number>()
  const generations = new Map<string, object>()
  // The cursor of the last head read is independent of how far back the user paged.
  const heads = new Map<string, Pick<MessagePage, "windows" | "cursor">>()
  const generation = (sessionID: string) => {
    const current = generations.get(sessionID)
    if (current) return current
    const created = {}
    generations.set(sessionID, created)
    return created
  }
  const [meta, setMeta] = createStore({
    limit: {} as Record<string, number | undefined>,
    cursor: {} as Record<string, string | undefined>,
    complete: {} as Record<string, boolean | undefined>,
    reachedStart: {} as Record<string, boolean | undefined>,
    tailContext: {} as Record<string, string | undefined>,
    loading: {} as Record<string, boolean | undefined>,
    at: {} as Record<string, number | undefined>,
  })

  const remember = (session: Session) => {
    const pending = requests.get(session.id)
    if (pending) pending.update.received = true
    const previous = data.info[session.id]
    if (previous && hydratedReverts.has(previous) && hydratedReverts.get(previous) !== JSON.stringify(session.revert))
      hydratedReverts.delete(previous)
    setData("info", session.id, reconcile(session))
    options?.onSession?.(session)
    infoSeen.delete(session.id)
    infoSeen.add(session.id)
    if (infoSeen.size > sessionInfoLimit) {
      const preserve = new Set([
        ...pinned.keys(),
        ...requests.keys(),
        ...inflight.keys(),
        ...inflightDiff.keys(),
        ...inflightTodo.keys(),
        ...messageLoads.keys(),
        ...optimistic.keys(),
        ...Object.entries(data.permission)
          .filter(([, items]) => items.length > 0)
          .map(([sessionID]) => sessionID),
        ...Object.entries(data.question)
          .filter(([, items]) => items.length > 0)
          .map(([sessionID]) => sessionID),
        ...Object.entries(data.session_status)
          .filter(([, status]) => status.type !== "idle")
          .map(([sessionID]) => sessionID),
      ])
      const visited = new Set<string>()
      for (const sessionID of preserve) {
        let current = data.info[sessionID]
        while (current && !visited.has(current.id)) {
          visited.add(current.id)
          preserve.add(current.id)
          current = current.parentID ? data.info[current.parentID] : undefined
        }
      }
      const stale: string[] = []
      for (const sessionID of infoSeen) {
        if (infoSeen.size - stale.length <= sessionInfoLimit) break
        if (!preserve.has(sessionID)) stale.push(sessionID)
      }
      stale.forEach((sessionID) => infoSeen.delete(sessionID))
      stale.forEach((sessionID) => generations.delete(sessionID))
      setData(
        "info",
        produce((draft) => stale.forEach((sessionID) => delete draft[sessionID])),
      )
    }
    return session
  }

  const resolve = (sessionID: string, options?: { force?: boolean }) => {
    const cached = data.info[sessionID]
    // Session lists may contain a historical unprojected revert. Fetch its
    // canonical boundary before reusing it as the visible conversation state.
    if (
      cached &&
      !options?.force &&
      (!cached.revert ||
        (cached.revert.boundary && cached.revert.messageIDs) ||
        hydratedReverts.get(cached) === JSON.stringify(cached.revert))
    )
      return Promise.resolve(cached)
    const pending = requests.get(sessionID)
    if (pending) return pending.promise
    const active = generation(sessionID)
    const update = { received: false }
    const promise = client.session.get({ sessionID }).then((result) => {
      if (!result.data) throw sessionNotFoundError(sessionID)
      if (generations.get(sessionID) !== active) return result.data
      const current = data.info[sessionID]
      if (update.received && current) return current
      const received = remember(result.data)
      const cached = data.info[sessionID]
      // Older servers cannot project this boundary. Retry only after it changes
      // or an explicit force refresh, rather than on every history page load.
      if (cached?.revert && (!cached.revert.boundary || !cached.revert.messageIDs))
        hydratedReverts.set(cached, JSON.stringify(cached.revert))
      return received
    })
    const request = { promise, update }
    requests.set(sessionID, request)
    const cleanup = () => {
      if (requests.get(sessionID) === request) requests.delete(sessionID)
      if (
        generations.get(sessionID) === active &&
        !data.info[sessionID] &&
        !requests.has(sessionID) &&
        !messageLoads.has(sessionID) &&
        !inflight.has(sessionID) &&
        !inflightDiff.has(sessionID) &&
        !inflightTodo.has(sessionID)
      )
        generations.delete(sessionID)
    }
    void promise.then(cleanup, cleanup)
    return promise
  }

  const peekLineage = (sessionID: string) => {
    const session = data.info[sessionID]
    if (!session) return
    const seen = new Set([session.id])
    let root = session
    while (root.parentID) {
      if (seen.has(root.parentID)) throw new Error(`Session parent cycle: ${root.parentID}`)
      seen.add(root.parentID)
      const parent = data.info[root.parentID]
      if (!parent) return
      root = parent
    }
    return { session, root }
  }

  const clearOptimistic = (sessionID: string, messageID?: string) => {
    if (!messageID) {
      optimistic.delete(sessionID)
      return
    }
    const items = optimistic.get(sessionID)
    if (!items) return
    items.delete(messageID)
    if (items.size === 0) optimistic.delete(sessionID)
  }

  const clearOptimisticPart = (sessionID: string, messageID: string, partID: string) => {
    const items = optimistic.get(sessionID)
    const item = items?.get(messageID)
    if (!items || !item) return
    const parts = item.parts.filter((part) => part.id !== partID)
    const confirmedParts = item.confirmedParts?.filter((part) => part.id !== partID)
    if (parts.length === 0) {
      clearOptimistic(sessionID, messageID)
      return
    }
    items.set(messageID, { ...item, parts, confirmedParts, confirmedMessage: true })
  }

  const confirmOptimisticPart = (sessionID: string, messageID: string, part: Part) => {
    const items = optimistic.get(sessionID)
    const item = items?.get(messageID)
    if (!items || !item) return
    const parts = item.parts.filter((value) => value.id !== part.id)
    if (parts.length === 0) {
      clearOptimistic(sessionID, messageID)
      return
    }
    items.set(messageID, {
      ...item,
      parts,
      confirmedParts: merge(item.confirmedParts ?? [], [part]),
      confirmedMessage: true,
    })
  }

  const confirmOptimistic = (sessionID: string, messageID: string, confirmedParts: Part[]) => {
    const items = optimistic.get(sessionID)
    const item = items?.get(messageID)
    if (!items || !item) return
    const confirmed = new Set(confirmedParts.map((part) => part.id))
    const parts = item.parts.filter((part) => !confirmed.has(part.id))
    if (parts.length === 0) {
      clearOptimistic(sessionID, messageID)
      return
    }
    items.set(messageID, {
      ...item,
      parts,
      confirmedParts: merge(item.confirmedParts ?? [], confirmedParts),
      confirmedMessage: true,
    })
  }

  const trackPartChange = (sessionID: string, messageID: string, partID: string) => {
    const load = messageLoads.get(sessionID)
    if (!load) return
    // A part event keeps an existing parent when the fetched page omits it without overriding fetched metadata.
    const messages = data.message[sessionID]
    if (messages && Binary.search(messages, messageID, (message) => message.id).found)
      load.retainedMessages.add(messageID)
    const parts = load.touchedParts.get(messageID)
    if (parts) {
      parts.add(partID)
      return
    }
    load.touchedParts.set(messageID, new Set([partID]))
  }

  const resetMessageLoad = (sessionID: string, load: MessageLoadState, baseline?: MessageLoadBaseline) => {
    load.touchedMessages.clear()
    load.retainedMessages.clear()
    load.touchedParts.clear()
    load.carriedDeltaParts.clear()
    load.clearedMessageParts.clear()
    for (const messageID of load.removedMessages) {
      load.touchedMessages.add(messageID)
      load.clearedMessageParts.add(messageID)
    }
    for (const [messageID, parts] of load.deltaParts) {
      load.touchedParts.set(messageID, new Set(parts))
      load.carriedDeltaParts.set(messageID, new Set(parts))
      const messages = data.message[sessionID]
      if (messages && Binary.search(messages, messageID, (message) => message.id).found)
        load.retainedMessages.add(messageID)
    }
    for (const [messageID, parts] of load.removedParts) {
      const touched = load.touchedParts.get(messageID) ?? new Set<string>()
      parts.forEach((partID) => touched.add(partID))
      load.touchedParts.set(messageID, touched)
      const messages = data.message[sessionID]
      if (messages && Binary.search(messages, messageID, (message) => message.id).found)
        load.retainedMessages.add(messageID)
    }
    for (const [messageID, parts] of load.optimisticParts) {
      load.removedMessages.delete(messageID)
      load.clearedMessageParts.add(messageID)
      load.touchedMessages.add(messageID)
      const touched = load.touchedParts.get(messageID) ?? new Set<string>()
      parts.forEach((partID) => touched.add(partID))
      load.touchedParts.set(messageID, touched)
    }
    baseline?.touchedMessages.forEach((messageID) => load.touchedMessages.add(messageID))
    baseline?.retainedMessages.forEach((messageID) => load.retainedMessages.add(messageID))
    baseline?.clearedMessageParts.forEach((messageID) => load.clearedMessageParts.add(messageID))
    baseline?.touchedParts.forEach((parts, messageID) => {
      const touched = load.touchedParts.get(messageID) ?? new Set<string>()
      parts.forEach((partID) => touched.add(partID))
      load.touchedParts.set(messageID, touched)
    })
  }

  const messageLoadBaseline = (load: MessageLoadState, exclude: string): MessageLoadBaseline => ({
    touchedMessages: new Set([...load.touchedMessages].filter((messageID) => messageID !== exclude)),
    retainedMessages: new Set([...load.retainedMessages].filter((messageID) => messageID !== exclude)),
    touchedParts: new Map(
      [...load.touchedParts]
        .filter(([messageID]) => messageID !== exclude)
        .map(([messageID, parts]) => [messageID, new Set(parts)]),
    ),
    clearedMessageParts: new Set([...load.clearedMessageParts].filter((messageID) => messageID !== exclude)),
  })

  const evict = (sessionIDs: string[]) => {
    if (sessionIDs.length === 0) return
    const evicted = new Set(sessionIDs)
    for (const [messageID, sessionID] of provisionalMessages) {
      if (evicted.has(sessionID)) provisionalMessages.delete(messageID)
    }
    for (const [key, item] of deltaBases) {
      if (evicted.has(item.sessionID)) deltaBases.delete(key)
    }
    sessionIDs.forEach((sessionID) => {
      data.message[sessionID]?.forEach((message) => streamFragments.delete(message.id))
      generations.delete(sessionID)
      heads.delete(sessionID)
      clearOptimistic(sessionID)
      requests.delete(sessionID)
      inflight.delete(sessionID)
      forcedSync.delete(sessionID)
      messageRequests.delete(sessionID)
      queuedHeads.delete(sessionID)
      inflightDiff.delete(sessionID)
      inflightTodo.delete(sessionID)
      messageLoads.delete(sessionID)
      pendingParts.delete(sessionID)
      orphanParts.delete(sessionID)
      removedMessages.delete(sessionID)
    })
    setData(
      produce((draft) => {
        sessionIDs.forEach((sessionID) =>
          (draft.message[sessionID] ?? []).forEach((message) => delete draft.part_order[message.id]),
        )
        dropSessionCaches(draft, sessionIDs)
      }),
    )
    setMeta(
      produce((draft) => {
        for (const sessionID of sessionIDs) {
          delete draft.limit[sessionID]
          delete draft.cursor[sessionID]
          delete draft.complete[sessionID]
          delete draft.reachedStart[sessionID]
          delete draft.tailContext[sessionID]
          delete draft.loading[sessionID]
          delete draft.at[sessionID]
        }
      }),
    )
  }

  const protectedSessions = () =>
    new Set([
      ...pinned.keys(),
      ...requests.keys(),
      ...inflight.keys(),
      ...forcedSync.keys(),
      ...messageRequests.keys(),
      ...queuedHeads.keys(),
      ...inflightDiff.keys(),
      ...inflightTodo.keys(),
      ...messageLoads.keys(),
      ...optimistic.keys(),
      ...Object.entries(data.permission)
        .filter(([, items]) => items.length > 0)
        .map(([sessionID]) => sessionID),
      ...Object.entries(data.question)
        .filter(([, items]) => items.length > 0)
        .map(([sessionID]) => sessionID),
      ...Object.entries(data.session_status)
        .filter(([, status]) => status.type !== "idle")
        .map(([sessionID]) => sessionID),
    ])

  const touch = (sessionID: string) =>
    untrack(() =>
      evict(
        pickSessionCacheEvictions({ seen, keep: sessionID, limit: SESSION_CACHE_LIMIT, preserve: protectedSessions() }),
      ),
    )

  const fetchMessages = async (sessionID: string, size: HistoryPageSize, before?: string, onAttempt?: () => void, tail = false) => {
    const limit = size === "previous-turn" ? 8 : size
    if (options?.v2) {
      const page = await (options.retry ?? retry)(async () => {
        onAttempt?.()
        return loadSessionV2Page(client, await resolve(sessionID), limit, before, undefined,
          size === "previous-turn" ? "previous-turn" : tail ? "tail" : "transcript")
      })
      batch(() => {
        page.items.forEach((item) => {
          if (!page.projectedIDs.has(item.info.id)) return
          const compact = webCompaction(item.info)
          const progress = data.session_compaction[sessionID]
          if (compact && progress?.messageID === item.info.id && progress.status === "running")
            setData("session_compaction", sessionID, { ...progress, status: "completed", chars: compact.summary.length })
          if (item.info.role === "user" && optimistic.get(sessionID)?.has(item.info.id)) {
            const canonical = new Set(item.parts.map((part) => part.id))
            const optimisticIDs = new Set(
              optimistic
                .get(sessionID)!
                .get(item.info.id)!
                .parts.map((part) => part.id),
            )
            clearOptimistic(sessionID, item.info.id)
            setData("part", item.info.id, (parts = []) =>
              parts.filter((part) => !optimisticIDs.has(part.id) || canonical.has(part.id)),
            )
          }
          const ids = item.parts.map((part) => part.id)
          const canonical = new Set(ids)
          const current = data.part_order[item.info.id] ?? []
          const order = [...ids, ...current.filter((id) => !canonical.has(id))]
          // Replacing an unchanged order invalidates every history consumer. Commit
          // real order changes together so one snapshot causes one reactive update.
          if (current.length === order.length && current.every((id, index) => id === order[index])) return
          setData("part_order", item.info.id, order)
        })
      })
      return {
        session: page.items.map((item) => cleanMessage(item.info)).sort((a, b) => cmp(a.id, b.id)),
        part: page.items.map((item) => ({ id: item.info.id, part: item.parts.toSorted((a, b) => cmp(a.id, b.id)) })),
        cursor: page.cursor,
        complete: !page.cursor,
        tailContext: page.tailContext,
        windows: page.windows,
      }
    }
    const response = await (options?.retry ?? retry)(() => {
      onAttempt?.()
      return client.session.messages({ sessionID, limit, before })
    })
    const items = (response.data ?? []).filter((item) => !!item?.info?.id)
    return {
      session: items.map((item) => cleanMessage(item.info)).sort((a, b) => cmp(a.id, b.id)),
      part: items.map((item) => ({
        id: item.info.id,
        part: item.parts.filter((part) => !!part?.id).sort((a, b) => cmp(a.id, b.id)),
      })),
      cursor: response.response.headers.get("x-next-cursor") ?? undefined,
      complete: !response.response.headers.get("x-next-cursor"),
      windows: [{ newestFirst: items.map(item => item.info.id).reverse(), more: !!response.response.headers.get("x-next-cursor") }],
    }
  }

  const fetchMessage = async (sessionID: string, messageID: string, onAttempt?: () => void) => {
    if (options?.v2) {
      const response = await client.v2.session.message({ sessionID, messageID }, { throwOnError: false })
      if (response.data?.data) {
        const bundle = adaptSessionMessages([response.data.data], await resolve(sessionID))[0]
        if (bundle) return { message: bundle.info, parts: bundle.parts.toSorted((a, b) => cmp(a.id, b.id)) }
      }
    }
    const response = await (options?.retry ?? retry)(() => {
      onAttempt?.()
      return client.session.message({ sessionID, messageID })
    })
    if (!response.data?.info?.id) throw new Error(`Message not found: ${messageID}`)
    return {
      message: cleanMessage(response.data.info),
      parts: response.data.parts.filter((part) => !!part?.id).sort((a, b) => cmp(a.id, b.id)),
    }
  }

  const replaceMessages = (sessionID: string, messages: Message[]) => {
    const messageIDs = new Set(messages.map((message) => message.id))
    const previous = unwrap(data.message)[sessionID]
    // Refreshing a loaded window usually changes only the live reply. Passing the
    // entire window to reconcile would recursively unwrap every tool payload.
    if (previous?.length === messages.length && previous.every((message, index) => message.id === messages[index].id)) {
      messages.forEach((message, index) => {
        if (!isDeepEqual(previous[index], message)) setData("message", sessionID, index, reconcile(message))
      })
      return messageIDs
    }
    const dropped = previous?.filter((message) => !messageIDs.has(message.id)) ?? []
    // Solid unwraps raw objects recursively before keyed reconciliation. Pass
    // its existing proxies for retained IDs so a prepend only unwraps new data.
    const priorIndex = new Map(previous?.map((message, index) => [message.id, index]))
    const next = messages.map(message => {
      const index = priorIndex.get(message.id)
      return index !== undefined && isDeepEqual(previous![index], message)
        ? data.message[sessionID]![index]
        : message
    })
    setData("message", sessionID, reconcile(next, { key: "id" }))
    // Solid's server-side reconcile deletes trailing keys without truncating
    // arrays. A later prepend must see exactly the same dense list as the UI.
    if (data.message[sessionID]?.length !== next.length)
      setData("message", sessionID, produce(rows => { rows.length = next.length }))
    setData(
      produce((draft) => {
        for (const message of dropped) deleteMessageParts(draft, message.id)
      }),
    )
    return messageIDs
  }

  const replaceParts = (
    sessionID: string,
    items: MessagePage["part"],
    messageIDs: Set<string>,
    load?: MessageLoadState,
  ) => {
    const cachedParts = unwrap(data.part)
    const accumulatedText = unwrap(data.part_text_accum_delta)
    for (const item of items) {
      if (!messageIDs.has(item.id)) continue
      const previous = cachedParts[item.id] ?? []
      const positioned = new Set<string>()
      const fetched = load?.clearedMessageParts.has(item.id)
        ? []
        : item.part
            .filter((part) => !SKIP_PARTS.has(part.type))
            .map((part) => {
              const stream = streamFragments.get(item.id)?.get(part.id)
              if (!stream || (part.type !== "text" && part.type !== "reasoning")) return part
              positioned.add(part.id)
              const message = data.message[sessionID]?.find((value) => value.id === item.id)
              if (
                part.time?.end !== undefined ||
                (message?.role === "assistant" && message.time.completed !== undefined)
              ) {
                forgetStreamPart(item.id, part.id)
                return part
              }
              const current = data.part[item.id]?.find((value) => value.id === part.id)
              if (current?.type !== "text" && current?.type !== "reasoning")
                return { ...part, text: mergeStreamText(part.text, stream.pending) }
              if (current.time?.end !== undefined) return current
              // Both values are explicit prefixes of this exact message/part. A
              // late HTTP prefix must not truncate already positioned live text.
              return {
                ...part,
                text: mergeStreamText(
                  current.text.length > part.text.length ? current.text : part.text,
                  stream.pending,
                ),
              }
            })
      const fetchedIDs = new Set(fetched.map((part) => part.id))
      const pending = pendingParts.get(sessionID)?.get(item.id)
      const touched = new Set([...(load?.touchedParts.get(item.id) ?? []), ...(pending ?? [])])
      for (const part of fetched) {
        if (positioned.has(part.id)) {
          touched.delete(part.id)
          continue
        }
        const accumulated = accumulatedText[partTextKey(part)]
        const base = deltaBases.get(partTextKey(part))?.base
        const preserveDelta =
          base !== undefined &&
          accumulated !== undefined &&
          "text" in part &&
          typeof part.text === "string" &&
          part.text.startsWith(base) &&
          accumulated.startsWith(part.text) &&
          accumulated !== part.text
        if (preserveDelta) touched.add(part.id)
        if (load?.carriedDeltaParts.get(item.id)?.has(part.id) && !preserveDelta) touched.delete(part.id)
      }
      for (const partID of load?.carriedDeltaParts.get(item.id) ?? []) {
        if (!fetchedIDs.has(partID)) touched.delete(partID)
      }
      const parts = touched.size || fetchedIDs.size !== fetched.length ? reconcileFetched(fetched, previous, { touched }) : fetched
      if (!parts.length) {
        orphanParts.get(sessionID)?.delete(item.id)
        setData(produce((draft) => deleteMessageParts(draft, item.id)))
        continue
      }
      for (const part of previous) {
        const key = partTextKey(part)
        if (accumulatedText[key] === undefined && !deltaBases.has(key)) continue
        if (touched.has(part.id) && parts.some((value) => value.id === part.id)) continue
        setData("part_text_accum_delta", produce((draft) => { delete draft[key] }))
        deltaBases.delete(key)
      }
      if (!isDeepEqual(previous, parts)) setData("part", item.id, reconcile(parts, { key: "id" }))
      orphanParts.get(sessionID)?.delete(item.id)
    }
  }

  const applyMessagePage = (
    sessionID: string,
    page: MessagePage,
    load: MessageLoadState | undefined,
    preserveUnfetched: boolean | ((message: Message) => boolean),
    cleanupOrphans: boolean,
    retainCursor: boolean,
  ) => {
    const merged = mergeOptimisticPage(page, [...(optimistic.get(sessionID)?.values() ?? [])])
    merged.observed.forEach((item) => {
      if (!load?.clearedMessageParts.has(item.messageID)) confirmOptimistic(sessionID, item.messageID, item.parts)
    })
    const touchedMessages = new Set([...(load?.touchedMessages ?? []), ...(removedMessages.get(sessionID) ?? [])])
    const fetchedByID = new Map(merged.session.map((message) => [message.id, message]))
    const current = (unwrap(data.message)[sessionID] ?? []).map((message) => {
      if (!provisionalMessages.has(message.id) || message.role !== "assistant") return message
      const fetched = fetchedByID.get(message.id)
      if (fetched?.role !== "assistant") return message
      provisionalMessages.delete(message.id)
      // Live deltas can create an assistant before its user/model metadata is
      // loaded. Hydrate that metadata without reverting a later terminal event.
      if (message.time.completed === undefined) return fetched
      return {
        ...message,
        parentID: fetched.parentID,
        modelID: fetched.modelID,
        providerID: fetched.providerID,
        agent: fetched.agent,
        mode: fetched.mode,
        path: fetched.path,
        time: { ...message.time, created: fetched.time.created },
      }
    })
    const messages = reconcileFetched(merged.session, current, {
      touched: touchedMessages,
      retained: load?.retainedMessages,
      preserveUnfetched,
    })
    batch(() => {
      const messageIDs = replaceMessages(sessionID, messages)
      replaceParts(sessionID, merged.part, messageIDs, load)
      const orphans = orphanParts.get(sessionID)
      if (cleanupOrphans && page.complete && orphans) {
        for (const messageID of orphans) {
          if (!messageIDs.has(messageID)) setData(produce((draft) => deleteMessageParts(draft, messageID)))
        }
        orphanParts.delete(sessionID)
      }
      setMeta("limit", sessionID, messages.length)
      if (!retainCursor) {
        setMeta("cursor", sessionID, merged.cursor)
        setMeta("complete", sessionID, merged.complete)
      }
      if (merged.complete) setMeta("reachedStart", sessionID, true)
      if (cleanupOrphans) setMeta("at", sessionID, Date.now())
    })
  }

  const loadMessagePage = async (sessionID: string, limit: HistoryPageSize, before?: string, mode?: "refresh" | "prepend" | "tail") => {
    if (meta.loading[sessionID]) return
    const active = generation(sessionID)
    const load: MessageLoadState = {
      touchedMessages: new Set(),
      removedMessages: new Set(),
      retainedMessages: new Set(),
      touchedParts: new Map(),
      deltaParts: new Map(),
      carriedDeltaParts: new Map(),
      removedParts: new Map(),
      optimisticParts: new Map(),
      orphanParents: new Set(),
      clearedMessageParts: new Set(),
    }
    messageLoads.set(sessionID, load)
    setMeta("loading", sessionID, true)
    let applied = false
    try {
      const tail = mode === "tail" || (mode === "refresh" && meta.limit[sessionID] === undefined)
      const page = await fetchMessages(sessionID, limit, before, () => resetMessageLoad(sessionID, load), tail)
      const first = page.session.reduce<Message | undefined>(
        (oldest, message) => (!oldest || cmpMessage(message, oldest) < 0 ? message : oldest),
        undefined,
      )
      if (generations.get(sessionID) !== active) return

      const parents = [] as Awaited<ReturnType<typeof fetchMessage>>[]
      if (mode !== "prepend") {
        const users = new Set([
          ...page.session.filter((message) => message.role === "user").map((message) => message.id),
          ...(data.message[sessionID] ?? [])
            .filter((message) => {
              if (message.role !== "user") return false
              const item = optimistic.get(sessionID)?.get(message.id)
              return load.touchedMessages.has(message.id) && (!item || item.confirmedMessage === true)
            })
            .map((message) => message.id),
        ])
        const parentIDs = [
          ...new Set(
            page.session.flatMap((message) =>
              message.role === "assistant" && message.parentID && !users.has(message.parentID)
                ? [message.parentID]
                : [],
            ),
          ),
        ]
        for (const parentID of parentIDs) {
          if (generations.get(sessionID) !== active) break
          const parent = await fetchMessage(sessionID, parentID, () =>
            resetMessageLoad(sessionID, load, messageLoadBaseline(load, parentID)),
          )
          if (parent.message.role !== "user") throw new Error(`Assistant parent is not a user message: ${parentID}`)
          parents.push(parent)
        }
      }
      if (generations.get(sessionID) !== active) return
      const result =
        mode === "prepend"
          ? page
          : {
              ...page,
              session: merge(
                page.session,
                parents.map((parent) => parent.message),
              ),
              part: merge(
                page.part,
                parents.map((parent) => ({ id: parent.message.id, part: parent.parts })),
              ),
            }
      const previous = heads.get(sessionID)
      const refresh = mode === "refresh" && previous && !result.complete
        ? compareHeadWindows(previous, page)
        : undefined
      const preserveUnfetched = refresh
        ? (message: Message) => refresh.connected && !refresh.removed.has(message.id)
        : mode === "prepend" || (!result.complete && (!first || ((message: Message) => cmpMessage(message, first) < 0)))
      if (refresh && !refresh.connected) setMeta("reachedStart", sessionID, false)
      applyMessagePage(
        sessionID,
        result,
        messageLoads.get(sessionID) === load ? load : undefined,
        preserveUnfetched,
        mode !== "prepend",
        !!refresh?.connected && previous?.cursor === page.cursor,
      )
      if (mode !== "prepend") heads.set(sessionID, { windows: page.windows, cursor: page.cursor })
      if (mode === "prepend" && meta.tailContext[sessionID] && previous && previous.cursor === before) {
        // This fills the middle of the initial head. Keep those identities in
        // its revision window so a later refresh observes deletions there too.
        heads.set(sessionID, {
          windows: page.windows.map((window, index) => ({
            newestFirst: [...new Set([...previous.windows[index].newestFirst, ...window.newestFirst])],
            more: window.more,
          })),
          cursor: page.cursor,
        })
      }
      if (mode !== "prepend" || page.complete || page.session.some(item => item.id === meta.tailContext[sessionID]))
        setMeta("tailContext", sessionID, page.tailContext)
      applied = true
    } finally {
      if (!applied && generations.get(sessionID) === active && messageLoads.get(sessionID) === load) {
        for (const messageID of load.orphanParents) {
          if (!orphanParts.get(sessionID)?.has(messageID)) continue
          setData(produce((draft) => deleteMessageParts(draft, messageID)))
          orphanParts.get(sessionID)?.delete(messageID)
        }
        if (orphanParts.get(sessionID)?.size === 0) orphanParts.delete(sessionID)
      }
      if (messageLoads.get(sessionID) === load) messageLoads.delete(sessionID)
      if (generations.get(sessionID) === active) setMeta("loading", sessionID, false)
    }
  }

  const loadMessages = (
    sessionID: string,
    limit: HistoryPageSize,
    before?: string,
    mode?: "refresh" | "prepend" | "tail",
  ): Promise<void> => {
    const pending = messageRequests.get(sessionID)
    if (pending && mode !== "prepend") {
      const active = generation(sessionID)
      return runInflight(queuedHeads, sessionID, async () => {
        await pending.catch(() => {})
        while (messageRequests.has(sessionID)) await messageRequests.get(sessionID)!.catch(() => {})
        if (generations.get(sessionID) !== active) return
        await runInflight(messageRequests, sessionID, () => loadMessagePage(sessionID, limit, before, mode))
      })
    }
    return runInflight(messageRequests, sessionID, () => loadMessagePage(sessionID, limit, before, mode))
  }

  const syncHead = (sessionID: string, options?: { force?: boolean; messageLimit?: number; preferCache?: boolean }) => {
    return runInflight(inflight, sessionID, async () => {
      const cached = data.message[sessionID] !== undefined && meta.limit[sessionID] !== undefined
      if (cached && data.info[sessionID] && !options?.force) return
      await Promise.all([
        resolve(sessionID, options),
        cached && !options?.force
          ? Promise.resolve()
          : loadMessages(sessionID, options?.messageLimit ?? (meta.limit[sessionID] || initialMessagePageSize),
            undefined, !cached && options?.preferCache ? "tail" : undefined),
      ])
    })
  }

  // Callers track their selection, not the cache reads performed by this command.
  // Keep execution synchronous so SSE tracking is installed before returning.
  const sync = (sessionID: string, options?: { force?: boolean; messageLimit?: number; preferCache?: boolean }): Promise<void> =>
    untrack(() => {
      touch(sessionID)
      // Navigation can paint a usable cached transcript while an SSE repair or
      // refresh is pending. Explicit synchronization still joins the in-flight read.
      if (options?.preferCache && !options.force && meta.limit[sessionID] !== undefined && data.info[sessionID])
        return Promise.resolve()
      // Status is independent of directory/model initialization. An existing
      // runner must remain stoppable even before its first message is available.
      if (requestsV2.enabled && data.message[sessionID] === undefined)
        void refreshStatus(sessionID).catch(() => {})
      if (!options?.force) return syncHead(sessionID, options)
      const limit = Math.max(options.messageLimit ?? 0, meta.limit[sessionID] || initialMessagePageSize)
      const pending = forcedSync.get(sessionID)
      if (pending) {
        pending.limit = Math.max(pending.limit, limit)
        if (pending.phase === "reading") pending.again = true
        return pending.promise
      }
      const active = generation(sessionID)
      const request = { phase: "waiting" as "waiting" | "reading", again: false, limit, promise: Promise.resolve() }
      // Install message-load tracking before sync() returns so immediate SSE
      // removals, re-adds and optimistic parts belong to this refresh generation.
      request.promise = (async () => {
        do {
          request.phase = "waiting"
          // Calls waiting on the same old read can share one fresh head. Once that
          // head starts, another force can represent a later copy/commit boundary.
          while (inflight.has(sessionID) || messageRequests.has(sessionID) || queuedHeads.has(sessionID)) {
            await Promise.allSettled([
              inflight.get(sessionID),
              messageRequests.get(sessionID),
              queuedHeads.get(sessionID),
            ])
          }
          if (generations.get(sessionID) !== active) return
          request.phase = "reading"
          request.again = false
          await syncHead(sessionID, { force: true, messageLimit: request.limit }).catch((error: unknown) => {
            if (!request.again) throw error
          })
        } while (request.again)
      })().finally(() => {
        if (forcedSync.get(sessionID) === request) forcedSync.delete(sessionID)
      })
      forcedSync.set(sessionID, request)
      return request.promise
    })

  const prefetch = async (sessionID: string, limit = initialMessagePageSize) => {
    touch(sessionID)
    await inflight.get(sessionID)
    if (
      Date.now() - (meta.at[sessionID] ?? 0) <= 15_000 &&
      (meta.complete[sessionID] || (data.message[sessionID]?.length ?? 0) >= limit)
    )
      return
    await runInflight(inflight, sessionID, () => loadMessages(sessionID, limit, undefined, "refresh"))
  }

  const eventSessionID = (event: { type: string; properties?: unknown }) => {
    const properties = event.properties
    if (!properties || typeof properties !== "object") return
    if ("sessionID" in properties && typeof properties.sessionID === "string") return properties.sessionID
    if (
      "info" in properties &&
      properties.info &&
      typeof properties.info === "object" &&
      "sessionID" in properties.info &&
      typeof properties.info.sessionID === "string"
    )
      return properties.info.sessionID
    if (
      "part" in properties &&
      properties.part &&
      typeof properties.part === "object" &&
      "sessionID" in properties.part &&
      typeof properties.part.sessionID === "string"
    )
      return properties.part.sessionID
  }

  const apply = (event: { type: string; properties?: unknown; id?: string }) => {
    const changedSession = eventSessionID(event)
    if (changedSession) statusVersions.set(changedSession, (statusVersions.get(changedSession) ?? 0) + 1)
    requestsV2.observe(event)
    if (options?.v2 && v2(event)) return
    const eventID = eventSessionID(event)
    if (eventID) {
      touch(eventID)
      if (
        !data.info[eventID] &&
        event.type !== "session.created" &&
        event.type !== "session.updated" &&
        event.type !== "session.deleted"
      )
        void resolve(eventID).catch(() => {})
    }
    switch (event.type) {
      case "session.created":
        remember((event.properties as { info: Session }).info)
        return
      case "session.updated": {
        const info = (event.properties as { info: Session }).info
        remember(info)
        // Archiving changes list visibility, not the open transcript's lifetime.
        // Normal cache eviction still bounds retained session content.
        return
      }
      case "session.deleted": {
        const sessionID = (event.properties as { info: Session }).info.id
        infoSeen.delete(sessionID)
        setData(
          "info",
          produce((draft) => void delete draft[sessionID]),
        )
        evict([sessionID])
        return
      }
      case "session.diff": {
        const props = event.properties as { sessionID: string; diff: SnapshotFileDiff[] }
        setData("session_diff", props.sessionID, reconcile(cleanDiffs(props.diff), { key: "file" }))
        return
      }
      case "todo.updated": {
        const props = event.properties as { sessionID: string; todos: Todo[] }
        // A pushed snapshot supersedes any read started before it.
        inflightTodo.delete(props.sessionID)
        setData("todo", props.sessionID, reconcile(props.todos, { key: "id" }))
        return
      }
      case "session.status": {
        const props = event.properties as { sessionID: string; status: SessionStatus }
        setData("session_status", props.sessionID, reconcile(props.status))
        if (options?.v2 && props.status.type === "idle" && data.message[props.sessionID])
          void refresh(props.sessionID).catch(() => {})
        return
      }
      case "session.compaction": {
        const compact = event.properties as WebCompactionEvent
        const sessionID = compact.properties.sessionID
        setData("session_compaction", sessionID, previous => updateWebCompaction(previous, compact))
        return
      }
      case "message.updated": {
        const props = event.properties as { info: Message; provisional?: boolean }
        const info = cleanMessage(props.info)
        if (props.provisional) provisionalMessages.set(info.id, info.sessionID)
        const load = messageLoads.get(info.sessionID)
        load?.touchedMessages.add(info.id)
        load?.removedMessages.delete(info.id)
        const items = optimistic.get(info.sessionID)
        const item = items?.get(info.id)
        if (items && item) {
          if (item.parts.length === 0) clearOptimistic(info.sessionID, info.id)
          if (item.parts.length > 0) items.set(info.id, { ...item, confirmedMessage: true })
        }
        const orphans = orphanParts.get(info.sessionID)
        orphans?.delete(info.id)
        if (orphans?.size === 0) orphanParts.delete(info.sessionID)
        const removedMessagesForSession = removedMessages.get(info.sessionID)
        removedMessagesForSession?.delete(info.id)
        if (removedMessagesForSession?.size === 0) removedMessages.delete(info.sessionID)
        const messages = data.message[info.sessionID]
        if (!messages) {
          setData("message", info.sessionID, [info])
          return
        }
        const result = Binary.search(messages, info.id, (message) => message.id)
        if (result.found) setData("message", info.sessionID, result.index, reconcile(info))
        if (!result.found)
          setData("message", info.sessionID, (value = []) => {
            const next = value.slice()
            next.splice(result.index, 0, info)
            return next
          })
        return
      }
      case "message.removed": {
        const props = event.properties as { sessionID: string; messageID: string }
        const load = messageLoads.get(props.sessionID)
        load?.touchedMessages.add(props.messageID)
        load?.removedMessages.add(props.messageID)
        load?.clearedMessageParts.add(props.messageID)
        load?.deltaParts.delete(props.messageID)
        load?.carriedDeltaParts.delete(props.messageID)
        load?.removedParts.delete(props.messageID)
        load?.optimisticParts.delete(props.messageID)
        pendingParts.get(props.sessionID)?.delete(props.messageID)
        if (pendingParts.get(props.sessionID)?.size === 0) pendingParts.delete(props.sessionID)
        const removedMessagesForSession = removedMessages.get(props.sessionID) ?? new Set<string>()
        removedMessagesForSession.add(props.messageID)
        removedMessages.set(props.sessionID, removedMessagesForSession)
        clearOptimistic(props.sessionID, props.messageID)
        setData(
          produce((draft) => {
            const messages = draft.message[props.sessionID]
            if (messages) {
              const result = Binary.search(messages, props.messageID, (message) => message.id)
              if (result.found) messages.splice(result.index, 1)
            }
            deleteMessageParts(draft, props.messageID)
          }),
        )
        return
      }
      case "message.part.updated": {
        const part = (event.properties as { part: Part }).part
        if (SKIP_PARTS.has(part.type)) return
        if ((part.type === "text" || part.type === "reasoning") && part.time?.end !== undefined)
          forgetStreamPart(part.messageID, part.id)
        const messages = data.message[part.sessionID]
        const load = messageLoads.get(part.sessionID)
        const missing = !messages || !Binary.search(messages, part.messageID, (message) => message.id).found
        // Outside a page load, accepting a part without its ordered parent event would create an unbounded orphan.
        if (
          missing &&
          (!load ||
            load.clearedMessageParts.has(part.messageID) ||
            removedMessages.get(part.sessionID)?.has(part.messageID))
        )
          return
        if (missing) {
          const orphans = orphanParts.get(part.sessionID) ?? new Set<string>()
          orphans.add(part.messageID)
          orphanParts.set(part.sessionID, orphans)
          load?.orphanParents.add(part.messageID)
        }
        const deltas = load?.deltaParts.get(part.messageID)
        deltas?.delete(part.id)
        if (deltas?.size === 0) load?.deltaParts.delete(part.messageID)
        const carried = load?.carriedDeltaParts.get(part.messageID)
        carried?.delete(part.id)
        if (carried?.size === 0) load?.carriedDeltaParts.delete(part.messageID)
        const removed = load?.removedParts.get(part.messageID)
        removed?.delete(part.id)
        if (removed?.size === 0) load?.removedParts.delete(part.messageID)
        const pending = pendingParts.get(part.sessionID)?.get(part.messageID)
        pending?.delete(part.id)
        if (pending?.size === 0) pendingParts.get(part.sessionID)?.delete(part.messageID)
        if (pendingParts.get(part.sessionID)?.size === 0) pendingParts.delete(part.sessionID)
        const optimistic = load?.optimisticParts.get(part.messageID)
        optimistic?.delete(part.id)
        if (optimistic?.size === 0) load?.optimisticParts.delete(part.messageID)
        deltaBases.delete(partTextKey(part))
        trackPartChange(part.sessionID, part.messageID, part.id)
        confirmOptimisticPart(part.sessionID, part.messageID, part)
        setData(
          "part_text_accum_delta",
          produce((draft) => void delete draft[partTextKey(part)]),
        )
        const parts = data.part[part.messageID]
        if (!parts) {
          setData("part", part.messageID, [part])
          return
        }
        const result = Binary.search(parts, part.id, (item) => item.id)
        if (result.found) setData("part", part.messageID, result.index, reconcile(part))
        if (!result.found)
          setData("part", part.messageID, (value = []) => {
            const next = value.slice()
            next.splice(result.index, 0, part)
            return next
          })
        return
      }
      case "message.part.removed": {
        const props = event.properties as { sessionID: string; messageID: string; partID: string }
        forgetStreamPart(props.messageID, props.partID)
        // Part removal is event-only on the server, so its tombstone lasts until a later update or eviction.
        const pending = pendingParts.get(props.sessionID) ?? new Map<string, Set<string>>()
        const parts = pending.get(props.messageID) ?? new Set<string>()
        parts.add(props.partID)
        pending.set(props.messageID, parts)
        pendingParts.set(props.sessionID, pending)
        const deltas = messageLoads.get(props.sessionID)?.deltaParts.get(props.messageID)
        deltas?.delete(props.partID)
        if (deltas?.size === 0) messageLoads.get(props.sessionID)?.deltaParts.delete(props.messageID)
        const load = messageLoads.get(props.sessionID)
        const carried = load?.carriedDeltaParts.get(props.messageID)
        carried?.delete(props.partID)
        if (carried?.size === 0) load?.carriedDeltaParts.delete(props.messageID)
        if (load) {
          const parts = load.removedParts.get(props.messageID) ?? new Set<string>()
          parts.add(props.partID)
          load.removedParts.set(props.messageID, parts)
          const optimistic = load.optimisticParts.get(props.messageID)
          optimistic?.delete(props.partID)
          if (optimistic?.size === 0) load.optimisticParts.delete(props.messageID)
        }
        trackPartChange(props.sessionID, props.messageID, props.partID)
        clearOptimisticPart(props.sessionID, props.messageID, props.partID)
        setData(
          produce((draft) => {
            delete draft.part_text_accum_delta[partTextKey({ messageID: props.messageID, id: props.partID })]
            deltaBases.delete(partTextKey({ messageID: props.messageID, id: props.partID }))
            const parts = draft.part[props.messageID]
            if (!parts) return
            const result = Binary.search(parts, props.partID, (part) => part.id)
            if (result.found) parts.splice(result.index, 1)
            if (parts.length === 0) delete draft.part[props.messageID]
          }),
        )
        return
      }
      case "message.part.delta": {
        const props = event.properties as {
          sessionID: string
          messageID: string
          partID: string
          field: string
          delta: string
          offset?: number
        }
        const parts = data.part[props.messageID]
        if (!parts) return
        const result = Binary.search(parts, props.partID, (part) => part.id)
        if (!result.found) return
        const part = parts[result.index]
        if (
          props.field === "text" &&
          props.offset !== undefined &&
          Number.isSafeInteger(props.offset) &&
          props.offset >= 0 &&
          (part.type === "text" || part.type === "reasoning")
        ) {
          const message = data.message[props.sessionID]?.find((value) => value.id === props.messageID)
          if (part.time?.end !== undefined || (message?.role === "assistant" && message.time.completed !== undefined))
            return
          const streams = streamFragments.get(props.messageID) ?? new Map<string, StreamPart>()
          streamFragments.set(props.messageID, streams)
          const stream = streams.get(props.partID) ?? { pending: new Map<number, string>(), refreshing: false }
          streams.set(props.partID, stream)
          stream.pending.set(props.offset, props.delta)
          const text = mergeStreamText(part.text, stream.pending)
          if (text !== part.text) {
            trackPartChange(props.sessionID, props.messageID, props.partID)
            setData(
              "part",
              props.messageID,
              result.index,
              produce((draft) => {
                if (draft.type === "text" || draft.type === "reasoning") draft.text = text
              }),
            )
          }
          if (stream.pending.size && !stream.refreshing) {
            stream.refreshing = true
            void refresh(props.sessionID)
              .catch(() => {})
              .finally(() => {
                stream.refreshing = false
              })
          }
          return
        }
        trackPartChange(props.sessionID, props.messageID, props.partID)
        const load = messageLoads.get(props.sessionID)
        if (load) {
          const parts = load.deltaParts.get(props.messageID) ?? new Set<string>()
          parts.add(props.partID)
          load.deltaParts.set(props.messageID, parts)
          const carried = load.carriedDeltaParts.get(props.messageID)
          carried?.delete(props.partID)
          if (carried?.size === 0) load.carriedDeltaParts.delete(props.messageID)
        }
        const field = props.field as keyof (typeof parts)[number]
        const current = parts[result.index]?.[field]
        if (
          !deltaBases.has(partTextKey({ messageID: props.messageID, id: props.partID })) &&
          typeof current === "string"
        )
          deltaBases.set(partTextKey({ messageID: props.messageID, id: props.partID }), {
            base: current,
            sessionID: props.sessionID,
          })
        setData(
          "part_text_accum_delta",
          partTextKey({ messageID: props.messageID, id: props.partID }),
          (value) => (value ?? (typeof current === "string" ? current : "")) + props.delta,
        )
        setData(
          "part",
          props.messageID,
          produce((draft) => {
            if (!draft) return
            const part = draft[result.index]
            const field = props.field as keyof typeof part
            ;(part[field] as string) = ((part[field] as string | undefined) ?? "") + props.delta
          }),
        )
        return
      }
      case "permission.asked": {
        const permission = event.properties as PermissionRequest
        const permissions = data.permission[permission.sessionID]
        if (!permissions) {
          setData("permission", permission.sessionID, [permission])
          return
        }
        const result = Binary.search(permissions, permission.id, (item) => item.id)
        if (result.found) setData("permission", permission.sessionID, result.index, reconcile(permission))
        if (!result.found)
          setData(
            "permission",
            permission.sessionID,
            produce((draft) => void draft.splice(result.index, 0, permission)),
          )
        return
      }
      case "permission.replied": {
        const props = event.properties as { sessionID: string; requestID: string }
        setData(
          "permission",
          props.sessionID,
          produce((draft) => {
            if (!draft) return
            const result = Binary.search(draft, props.requestID, (item) => item.id)
            if (result.found) draft.splice(result.index, 1)
          }),
        )
        return
      }
      case "question.asked": {
        const question = event.properties as QuestionRequest
        const questions = data.question[question.sessionID]
        if (!questions) {
          setData("question", question.sessionID, [question])
          return
        }
        const result = Binary.search(questions, question.id, (item) => item.id)
        if (result.found) setData("question", question.sessionID, result.index, reconcile(question))
        if (!result.found)
          setData(
            "question",
            question.sessionID,
            produce((draft) => void draft.splice(result.index, 0, question)),
          )
        return
      }
      case "question.replied":
      case "question.rejected": {
        const props = event.properties as { sessionID: string; requestID: string }
        setData(
          "question",
          props.sessionID,
          produce((draft) => {
            if (!draft) return
            const result = Binary.search(draft, props.requestID, (item) => item.id)
            if (result.found) draft.splice(result.index, 1)
          }),
        )
      }
    }
  }

  const refresh = (sessionID: string) => {
    const pending = refreshes.get(sessionID)
    if (pending) {
      pending.again = true
      return pending.promise
    }
    const item = { again: false, promise: Promise.resolve() }
    item.promise = Promise.resolve()
      .then(async () => {
        do {
          item.again = false
          await inflight.get(sessionID)
          await sync(sessionID, { force: true })
        } while (item.again)
      })
      .finally(() => refreshes.delete(sessionID))
    refreshes.set(sessionID, item)
    return item.promise
  }
  // Like the CLI, reconcile against the runner instead of treating one finished
  // provider step as an idle session. Tool continuations and queued inputs may remain.
  const statusSnapshot = (directory: string, prune = false) => {
    const versions = new Map(statusVersions)
    return (statuses: Record<string, SessionStatus>) => {
      const ids = new Set([
        ...Object.keys(data.session_status).filter((id) => data.info[id]?.directory === directory),
        ...Object.keys(statuses),
      ])
      batch(() => {
        for (const id of ids) {
          if (versions.get(id) !== statusVersions.get(id)) continue
          const status = statuses[id]
          // A new host is idle until the first prompt reaches its durable inbox.
          // Its bootstrap snapshot must not erase the pending local submission.
          if ((!status || status.type === "idle") && optimistic.get(id)?.size) continue
          const working = data.session_status[id]?.type !== "idle" && !!data.session_status[id]
          if (status) setData("session_status", id, reconcile(status))
          if (!status && !prune) setData("session_status", id, { type: "idle" })
          if (!status && prune)
            setData(
              "session_status",
              produce((draft) => {
                delete draft[id]
              }),
            )
          if (working && (!status || status.type === "idle") && options?.v2) void refresh(id).catch(() => {})
        }
      })
    }
  }
  const refreshStatus = async (sessionID: string) => {
    if (!options?.v2) return
    const info = data.info[sessionID] ?? (await resolve(sessionID))
    return runInflight(statusReads, info.directory, async () => {
      const applySnapshot = statusSnapshot(info.directory)
      const response = await client.session.status({ directory: info.directory }, { throwOnError: true })
      if (
        !response.data ||
        !Object.values(response.data).every((status) => status && ["busy", "idle", "retry"].includes(status.type))
      )
        return
      applySnapshot(response.data)
    })
  }
  const requestsV2 = createSessionRequests({
    client,
    v2: options?.v2 === true,
    apply,
    permissions: () => data.permission,
    questions: () => data.question,
    peek: (id) => data.info[id],
    remember,
    resolve,
    setPermissions: (id, items) => setData("permission", id, items),
    setQuestions: (id, items) => setData("question", id, items),
  })
  const v2 = createSessionV2Events({
    session: (id) => data.info[id],
    messages: (id) => data.message[id] ?? [],
    parts: (id) => data.part[id] ?? [],
    observe: options?.observe,
    refresh: (id) => {
      void refresh(id).catch(() => {})
      void refreshStatus(id).catch(() => {})
    },
    apply: (event) => {
      if (event.type === "message.updated") {
        const info = (event.properties as { info: Message }).info
        if (info.role === "user" && optimistic.get(info.sessionID)?.has(info.id)) {
          clearOptimistic(info.sessionID, info.id)
          setData("part", info.id, [])
        }
      }
      if (event.type === "message.part.updated") {
        const part = (event.properties as { part: Part }).part
        if (!data.part_order[part.messageID]?.includes(part.id))
          setData("part_order", part.messageID, (ids = []) => [...ids, part.id])
      }
      apply(event)
    },
  })

  return {
    data,
    set: setData,
    get: (sessionID: string) => data.info[sessionID],
    peek: (sessionID: string) => data.info[sessionID],
    remember,
    requests: requestsV2,
    refreshStatus,
    statusSnapshot,
    reconnect() {
      const ids = new Set([
        ...pinned.keys(),
        ...Object.keys(data.session_status).filter((id) => data.session_status[id]?.type !== "idle"),
      ])
      ids.forEach((id) => {
        void refresh(id).catch(() => {})
        void refreshStatus(id).catch(() => {})
      })
    },
    parts(messageID: string) {
      const parts = data.part[messageID] ?? []
      const order = data.part_order[messageID]
      if (!order || parts.length <= 1 || (parts.length === order.length && order.every((id, i) => parts[i].id === id)))
        return parts
      const indices = new Map(order.map((id, index) => [id, index]))
      return parts.toSorted((a, b) => (indices.get(a.id) ?? Infinity) - (indices.get(b.id) ?? Infinity))
    },
    resolve,
    lineage: {
      peek: peekLineage,
      async resolve(sessionID: string) {
        const session = await resolve(sessionID)
        return { session, root: await rootSession(session, resolve) }
      },
    },
    sync,
    refreshHead(sessionID: string) {
      return untrack(() => runInflight(inflight, sessionID, async () => {
        await Promise.all([
          resolve(sessionID, { force: true }),
          loadMessages(sessionID, initialMessagePageSize, undefined, "refresh"),
        ])
      }))
    },
    prefetch,
    shouldPrefetch(sessionID: string, limit = initialMessagePageSize) {
      if (data.message[sessionID] === undefined) return true
      if (Date.now() - (meta.at[sessionID] ?? 0) > 15_000) return true
      if (meta.complete[sessionID]) return false
      return (meta.limit[sessionID] ?? 0) < limit
    },
    fresh(sessionID: string, ttl: number) {
      return Date.now() - (meta.at[sessionID] ?? 0) <= ttl
    },
    optimistic: {
      has(sessionID: string, messageID: string) {
        return optimistic.get(sessionID)?.has(messageID) ?? false
      },
      add(input: { sessionID: string; message: Message; parts: Part[] }) {
        const parts = input.parts
          .filter((part) => !!part?.id && !SKIP_PARTS.has(part.type))
          .sort((a, b) => cmp(a.id, b.id))
        const load = messageLoads.get(input.sessionID)
        if (load?.clearedMessageParts.has(input.message.id)) {
          const touched = load.touchedParts.get(input.message.id) ?? new Set<string>()
          parts.forEach((part) => touched.add(part.id))
          load.touchedParts.set(input.message.id, touched)
        }
        if (load) {
          load.removedMessages.delete(input.message.id)
          load.optimisticParts.set(input.message.id, new Set(parts.map((part) => part.id)))
        }
        const items = optimistic.get(input.sessionID)
        const removedMessagesForSession = removedMessages.get(input.sessionID)
        removedMessagesForSession?.delete(input.message.id)
        if (removedMessagesForSession?.size === 0) removedMessages.delete(input.sessionID)
        if (items) items.set(input.message.id, { ...input, parts, confirmedParts: [] })
        if (!items)
          optimistic.set(input.sessionID, new Map([[input.message.id, { ...input, parts, confirmedParts: [] }]]))
        setData("message", input.sessionID, (messages = []) => merge(messages, [input.message]))
        setData(
          "part_text_accum_delta",
          produce((draft) => {
            for (const part of [...(data.part[input.message.id] ?? []), ...parts]) {
              delete draft[partTextKey(part)]
              deltaBases.delete(partTextKey(part))
            }
          }),
        )
        setData("part", input.message.id, parts)
      },
      remove(input: { sessionID: string; messageID: string }) {
        const item = optimistic.get(input.sessionID)?.get(input.messageID)
        if (!item) return
        messageLoads.get(input.sessionID)?.optimisticParts.delete(input.messageID)
        clearOptimistic(input.sessionID, input.messageID)
        if (item.confirmedMessage) {
          const partIDs = new Set(item.parts.map((part) => part.id))
          setData(
            produce((draft) => {
              for (const part of item.parts) {
                delete draft.part_text_accum_delta[partTextKey(part)]
                deltaBases.delete(partTextKey(part))
              }
              const parts = draft.part[input.messageID]
              if (!parts) return
              draft.part[input.messageID] = parts.filter((part) => !partIDs.has(part.id))
              if (draft.part[input.messageID]?.length === 0) delete draft.part[input.messageID]
            }),
          )
          return
        }
        setData("message", input.sessionID, (messages) => messages?.filter((message) => message.id !== input.messageID))
        setData(produce((draft) => deleteMessageParts(draft, input.messageID)))
      },
    },
    diff(sessionID: string, options?: { force?: boolean }) {
      touch(sessionID)
      if (data.session_diff[sessionID] !== undefined && !options?.force) return Promise.resolve()
      return runInflight(inflightDiff, sessionID, () => {
        const active = generation(sessionID)
        return retry(() => client.session.diff({ sessionID })).then((result) => {
          if (generations.get(sessionID) !== active) return
          setData("session_diff", sessionID, reconcile(cleanDiffs(result.data), { key: "file" }))
        })
      })
    },
    todo(sessionID: string, options?: { force?: boolean }) {
      touch(sessionID)
      if (data.todo[sessionID] !== undefined && !options?.force) return Promise.resolve()
      const pending: Promise<void> = runInflight(inflightTodo, sessionID, () => {
        const active = generation(sessionID)
        return retry(() => client.session.todo({ sessionID })).then((result) => {
          if (generations.get(sessionID) !== active || inflightTodo.get(sessionID) !== pending) return
          setData("todo", sessionID, reconcile(result.data ?? [], { key: "id" }))
        })
      })
      return pending
    },
    history: {
      partialTurn: (sessionID: string) => !!meta.tailContext[sessionID],
      cursor: (sessionID: string) => meta.cursor[sessionID],
      reachedStart: (sessionID: string) => meta.reachedStart[sessionID] === true,
      more: (sessionID: string) =>
        data.message[sessionID] !== undefined &&
        meta.limit[sessionID] !== undefined &&
        !meta.complete[sessionID] &&
        !!meta.cursor[sessionID],
      loading: (sessionID: string) => meta.loading[sessionID] ?? false,
      async loadMore(sessionID: string, count: HistoryPageSize = historyMessagePageSize) {
        touch(sessionID)
        if (meta.loading[sessionID] || meta.complete[sessionID] || !meta.cursor[sessionID]) return
        await loadMessages(sessionID, meta.tailContext[sessionID] ? "previous-turn" : count, meta.cursor[sessionID], "prepend")
      },
    },
    evict(sessionID: string) {
      if (protectedSessions().has(sessionID)) return
      seen.delete(sessionID)
      evict([sessionID])
    },
    pin(sessionID: string) {
      pinned.set(sessionID, (pinned.get(sessionID) ?? 0) + 1)
      touch(sessionID)
    },
    unpin(sessionID: string) {
      const count = pinned.get(sessionID)
      if (!count || count === 1) pinned.delete(sessionID)
      if (count && count > 1) pinned.set(sessionID, count - 1)
    },
    apply,
  }
}

export type ServerSession = ReturnType<typeof createServerSession>

// Compare each transport in its own pagination order. Native sequence order can
// differ from admission timestamps, and an overlap in legacy data says nothing
// about a gap in the native stream. Reopen a disjoint window from its new cursor.
function compareHeadWindows(previous: Pick<MessagePage, "windows" | "cursor">, page: MessagePage) {
  const removed = new Set<string>()
  const connected = page.windows.every((window, index) => {
    const prior = previous.windows[index]
    const received = new Set(window.newestFirst)
    const through = !window.more || previous.cursor === page.cursor
      ? prior.newestFirst.length - 1
      : prior.newestFirst.findLastIndex(id => received.has(id))
    if (window.more && through < 0 || !window.more && prior.more) return false
    for (const id of prior.newestFirst.slice(0, through + 1))
      if (!received.has(id)) removed.add(id)
    return true
  })
  return { connected, removed }
}
