import { createStore, reconcile } from "solid-js/store"
import { type Accessor, batch, createEffect, createMemo, createRoot, getOwner, onCleanup } from "solid-js"
import { useParams, useSearchParams } from "@solidjs/router"
import { createSimpleContext } from "@stodex-ai/ui/context"
import type { ServerSDK } from "./server-sdk"
import type { ServerSync } from "./server-sync"
import { usePlatform } from "@/context/platform"
import { useLanguage } from "@/context/language"
import { useSettings } from "@/context/settings"
import { base64Encode } from "@stodex-ai/core/util/encode"
import { decode64 } from "@/utils/base64"
import { EventSessionError } from "@stodex-ai/sdk/v2"
import { Persist, persisted } from "@/utils/persist"
import { historyDirectoryKey } from "@/utils/path-key"
import { playSoundById } from "@/utils/sound"
import { useGlobal } from "./global"
import { ServerConnection, useServer } from "./server"
import { type DraftTab, useTabs } from "./tabs"
import { parseServerKey } from "@/utils/session-route"
import type { ServerScope } from "@/utils/server-scope"

type NotificationBase = {
  directory?: string
  session?: string
  metadata?: unknown
  time: number
  viewed: boolean
}

type TurnCompleteNotification = NotificationBase & {
  type: "turn-complete"
}

type ErrorNotification = NotificationBase & {
  type: "error"
  error: EventSessionError["properties"]["error"]
}

type MessageNotification = NotificationBase & { type: "message"; messageID: string }

export type Notification = TurnCompleteNotification | ErrorNotification | MessageNotification

type NotificationIndex = {
  session: {
    all: Record<string, Notification[]>
    unseen: Record<string, Notification[]>
    unseenCount: Record<string, number>
    unseenHasError: Record<string, boolean>
  }
  project: {
    all: Record<string, Notification[]>
    unseen: Record<string, Notification[]>
    unseenCount: Record<string, number>
    unseenHasError: Record<string, boolean>
  }
}

const MAX_NOTIFICATIONS = 500
const NOTIFICATION_TTL_MS = 1000 * 60 * 60 * 24 * 30

// Earlier desktop versions stored directory-only errors under a synthetic session ID.
function hasSession(notification: Notification): notification is Notification & { session: string } {
  return !!notification.session && notification.session !== "global"
}

function pruneNotifications(list: Notification[]) {
  const cutoff = Date.now() - NOTIFICATION_TTL_MS
  const pruned = list.filter((n) => n.time >= cutoff)
  if (pruned.length <= MAX_NOTIFICATIONS) return pruned
  return pruned.slice(pruned.length - MAX_NOTIFICATIONS)
}

function createNotificationIndex(): NotificationIndex {
  return {
    session: {
      all: {},
      unseen: {},
      unseenCount: {},
      unseenHasError: {},
    },
    project: {
      all: {},
      unseen: {},
      unseenCount: {},
      unseenHasError: {},
    },
  }
}

function buildNotificationIndex(list: Notification[]) {
  const index = createNotificationIndex()

  list.forEach((notification) => {
    if (hasSession(notification)) {
      const all = index.session.all[notification.session] ?? []
      index.session.all[notification.session] = [...all, notification]
      if (!notification.viewed) {
        const unseen = index.session.unseen[notification.session] ?? []
        index.session.unseen[notification.session] = [...unseen, notification]
        index.session.unseenCount[notification.session] = unseen.length + 1
        if (notification.type === "error") index.session.unseenHasError[notification.session] = true
      }
    }

    if (notification.directory) {
      const directory = historyDirectoryKey(notification.directory)
      const all = index.project.all[directory] ?? []
      index.project.all[directory] = [...all, notification]
      if (!notification.viewed) {
        const unseen = index.project.unseen[directory] ?? []
        index.project.unseen[directory] = [...unseen, notification]
        index.project.unseenCount[directory] = unseen.length + 1
        if (notification.type === "error") index.project.unseenHasError[directory] = true
      }
    }
  })

  return index
}

export const { use: useNotification, provider: NotificationProvider } = createSimpleContext({
  name: "Notification",
  gate: false,
  init: () => {
    const params = useParams<{ serverKey?: string; dir?: string; id?: string }>()
    const [search] = useSearchParams<{ draftId?: string }>()
    const global = useGlobal()
    const server = useServer()
    const tabs = useTabs()
    const platform = usePlatform()
    const settings = useSettings()
    const language = useLanguage()
    const owner = getOwner()
    const states = new Map<ServerScope, { dispose: () => void; state: NotificationState }>()

    const activeServer = createMemo(() => {
      if (params.serverKey) return parseServerKey(params.serverKey)
      if (search.draftId) {
        const draft = tabs.store.find((tab): tab is DraftTab => tab.type === "draft" && tab.draftID === search.draftId)
        if (draft) return draft.server
      }
      return server.key
    })
    const activeDirectory = createMemo(() => decode64(params.dir))
    const activeSession = createMemo(() => params.id)

    const empty: Notification[] = []
    const unavailableIndex = {
      all: (_key: string) => empty,
      unseen: (_key: string) => empty,
      unseenCount: (_key: string) => 0,
      unseenHasError: (_key: string) => false,
      markViewed: (_key: string) => {},
    }
    const unavailable = {
      ready: () => false,
      session: unavailableIndex,
      project: { ...unavailableIndex, markNoticesViewed: (_directory: string) => {} },
    }

    const ensure = (key: ServerConnection.Key | undefined) => {
      const conn = global.servers.list().find((item) => ServerConnection.key(item) === key)
      // A deep link or a retained tab may refer to a server that is not registered yet.
      if (!conn) return unavailable
      const ctx = global.ensureServerCtx(conn)
      const existing = states.get(ctx.sdk.scope)
      if (existing) return existing.state
      const root = createRoot(
        (dispose) => ({
          dispose,
          state: createServerNotificationState({
            sdk: ctx.sdk,
            sync: ctx.sync,
            active: () => activeServer() !== undefined && server.scope(activeServer()) === ctx.sdk.scope,
            directory: activeDirectory,
            sessionID: activeSession,
            platform,
            settings,
            language,
          }),
        }),
        owner ?? undefined,
      )
      states.set(ctx.sdk.scope, root)
      return root.state
    }

    createEffect(() => {
      global.servers.list().forEach((conn) => ensure(ServerConnection.key(conn)))
    })

    createEffect(() => {
      const scopes = new Set(global.servers.list().map((conn) => server.scope(ServerConnection.key(conn))))
      states.forEach((value, scope) => {
        if (scopes.has(scope)) return
        value.dispose()
        states.delete(scope)
      })
    })

    onCleanup(() => states.forEach((value) => value.dispose()))

    const selected = () => ensure(activeServer())

    return {
      ready: () => selected().ready(),
      ensureServerState: ensure,
      session: {
        all: (session: string) => selected().session.all(session),
        unseen: (session: string) => selected().session.unseen(session),
        unseenCount: (session: string) => selected().session.unseenCount(session),
        unseenHasError: (session: string) => selected().session.unseenHasError(session),
        markViewed: (session: string) => selected().session.markViewed(session),
      },
      project: {
        all: (directory: string) => selected().project.all(directory),
        unseen: (directory: string) => selected().project.unseen(directory),
        unseenCount: (directory: string) => selected().project.unseenCount(directory),
        unseenHasError: (directory: string) => selected().project.unseenHasError(directory),
        markViewed: (directory: string) => selected().project.markViewed(directory),
      },
    }
  },
})

type NotificationState = ReturnType<typeof createServerNotificationState>

function createServerNotificationState(input: {
  sdk: ServerSDK
  sync: ServerSync
  active: Accessor<boolean>
  directory: Accessor<string | undefined>
  sessionID: Accessor<string | undefined>
  platform: ReturnType<typeof usePlatform>
  settings: ReturnType<typeof useSettings>
  language: ReturnType<typeof useLanguage>
}) {
  const serverSDK = () => input.sdk
  const serverSync = () => input.sync
  const platform = input.platform
  const settings = input.settings
  const language = input.language

  const empty: Notification[] = []

  const currentDirectory = input.directory
  const currentSession = input.sessionID

  const [store, setStore, _, ready] = persisted(
    Persist.serverGlobal(serverSDK().scope, "notification", ["notification.v1"]),
    createStore({
      list: [] as Notification[],
    }),
  )
  const [index, setIndex] = createStore<NotificationIndex>(buildNotificationIndex(store.list))

  const meta = { pruned: false, disposed: false }
  const pendingVisits = new Set<string>()
  const pendingSessionReads = new Set<string>()
  const lifecycles = new Map<string, { status: "archived" | "deleted" | "active" }>()

  const updateUnseen = (scope: "session" | "project", key: string, unseen: Notification[]) => {
    setIndex(scope, "unseen", key, unseen)
    setIndex(scope, "unseenCount", key, unseen.length)
    setIndex(
      scope,
      "unseenHasError",
      key,
      unseen.some((notification) => notification.type === "error"),
    )
  }

  const appendToIndex = (notification: Notification) => {
    if (hasSession(notification)) {
      setIndex("session", "all", notification.session, (all = []) => [...all, notification])
      if (!notification.viewed) {
        setIndex("session", "unseen", notification.session, (unseen = []) => [...unseen, notification])
        setIndex("session", "unseenCount", notification.session, (count = 0) => count + 1)
        if (notification.type === "error") setIndex("session", "unseenHasError", notification.session, true)
      }
    }

    if (notification.directory) {
      const directory = historyDirectoryKey(notification.directory)
      setIndex("project", "all", directory, (all = []) => [...all, notification])
      if (!notification.viewed) {
        setIndex("project", "unseen", directory, (unseen = []) => [...unseen, notification])
        setIndex("project", "unseenCount", directory, (count = 0) => count + 1)
        if (notification.type === "error") setIndex("project", "unseenHasError", directory, true)
      }
    }
  }

  const removeFromIndex = (notification: Notification) => {
    if (hasSession(notification)) {
      setIndex("session", "all", notification.session, (all = []) => all.filter((n) => n !== notification))
      if (!notification.viewed) {
        const unseen = (index.session.unseen[notification.session] ?? empty).filter((n) => n !== notification)
        updateUnseen("session", notification.session, unseen)
      }
    }

    if (notification.directory) {
      const directory = historyDirectoryKey(notification.directory)
      setIndex("project", "all", directory, (all = []) => all.filter((n) => n !== notification))
      if (!notification.viewed) {
        const unseen = (index.project.unseen[directory] ?? empty).filter((n) => n !== notification)
        updateUnseen("project", directory, unseen)
      }
    }
  }

  const markNoticesViewed = (path: string) => {
    const directory = historyDirectoryKey(path)
    if (!meta.pruned) {
      pendingVisits.add(directory)
      return
    }
    const unseen = index.project.unseen[directory] ?? empty
    if (!unseen.some(n => !hasSession(n))) return
    batch(() => {
      setStore("list", n => !n.viewed && !hasSession(n) && !!n.directory && historyDirectoryKey(n.directory) === directory, "viewed", true)
      updateUnseen("project", directory, unseen.filter(hasSession))
    })
  }

  const markSessionViewed = (session: string) => {
    if (!meta.pruned) {
      pendingSessionReads.add(session)
      return
    }
    const unseen = index.session.unseen[session] ?? empty
    if (!unseen.length) return
    const projects = new Set(unseen.flatMap(n => n.directory ? [historyDirectoryKey(n.directory)] : []))
    batch(() => {
      setStore("list", n => n.session === session && !n.viewed, "viewed", true)
      updateUnseen("session", session, [])
      projects.forEach(directory => {
        updateUnseen("project", directory, (index.project.unseen[directory] ?? empty).filter(n => n.session !== session))
      })
    })
  }

  createEffect(() => {
    if (!ready()) return
    if (meta.pruned) return
    meta.pruned = true
    const list = pruneNotifications(store.list)
    batch(() => {
      setStore("list", list)
      setIndex(reconcile(buildNotificationIndex(list), { merge: false }))
      pendingVisits.forEach(markNoticesViewed)
      pendingVisits.clear()
      pendingSessionReads.forEach(markSessionViewed)
      pendingSessionReads.clear()
    })
  })

  const append = (notification: Notification) => {
    const list = pruneNotifications([...store.list, notification])
    const keep = new Set(list)
    const removed = store.list.filter((n) => !keep.has(n))

    batch(() => {
      if (keep.has(notification)) appendToIndex(notification)
      removed.forEach((n) => removeFromIndex(n))
      setStore("list", list)
    })
  }

  const lookup = async (directory: string, sessionID?: string) => {
    if (!sessionID) return undefined
    const sync = serverSync().ensureDirSyncContext(directory)
    const session = sync.session.get(sessionID)
    if (session) return session
    return sync.session
      .sync(sessionID)
      .then(() => sync.session.get(sessionID))
      .catch(() => undefined)
  }

  const inspectSession = (directory: string, sessionID: string | undefined, visit: (session: Awaited<ReturnType<typeof lookup>>) => void) => {
    const before = sessionID ? lifecycles.get(sessionID) : undefined
    if (before && before.status !== "active") return
    void lookup(directory, sessionID).then(session => {
      // An old lookup cannot reintroduce unread activity after an archive/delete, even if the session was since restored.
      if (meta.disposed || (sessionID && before !== lifecycles.get(sessionID))) return
      if (session?.time.archived != null) return markSessionViewed(session.id)
      visit(session)
    })
  }

  const viewedInCurrentSession = (directory: string, sessionID?: string) => {
    if (!input.active()) return false
    const activeDirectory = currentDirectory()
    const activeSession = currentSession()
    if (!activeSession) return false
    if (!sessionID) return false
    if (activeDirectory && historyDirectoryKey(directory) !== historyDirectoryKey(activeDirectory)) return false
    return sessionID === activeSession
  }

  const handleSessionIdle = (directory: string, event: { properties: { sessionID?: string } }, time: number) => {
    const sessionID = event.properties.sessionID
    inspectSession(directory, sessionID, (session) => {
      if (!session) return
      if (session.parentID) return

      if (settings.sounds.agentEnabled()) {
        void playSoundById(settings.sounds.agent())
      }

      append({
        directory,
        time,
        viewed: viewedInCurrentSession(directory, sessionID),
        type: "turn-complete",
        session: sessionID,
      })

      const href = `/${base64Encode(directory)}/session/${sessionID}`
      if (settings.notifications.agent()) {
        void platform.notify(language.t("notification.session.responseReady.title"), session.title ?? sessionID, href)
      }
    })
  }

  const handleSessionError = (
    directory: string,
    event: { properties: { sessionID?: string; error?: EventSessionError["properties"]["error"] } },
    time: number,
  ) => {
    const sessionID = event.properties.sessionID
    inspectSession(directory, sessionID, (session) => {
      if (session?.parentID) return

      if (settings.sounds.errorsEnabled()) {
        void playSoundById(settings.sounds.errors())
      }

      const error = "error" in event.properties ? event.properties.error : undefined
      append({
        directory,
        time,
        viewed: viewedInCurrentSession(directory, sessionID),
        type: "error",
        session: sessionID,
        error,
      })
      const description =
        session?.title ??
        (typeof error === "string" ? error : language.t("notification.session.error.fallbackDescription"))
      const href = sessionID ? `/${base64Encode(directory)}/session/${sessionID}` : `/${base64Encode(directory)}`
      if (settings.notifications.errors()) {
        void platform.notify(language.t("notification.session.error.title"), description, href)
      }
    })
  }

  const observedMessages = new Set<string>()
  const handleMessage = (directory: string, sessionID: string, messageID: string) => {
    const key = `${sessionID}/${messageID}`
    if (observedMessages.has(key)) return
    observedMessages.add(key)
    if (observedMessages.size > 4096) observedMessages.delete(observedMessages.values().next().value!)
    if (
      store.list.some((item) => item.type === "message" && item.session === sessionID && item.messageID === messageID)
    )
      return
    inspectSession(directory, sessionID, (session) => {
      if (!session || session.parentID) return
      append({
        type: "message",
        messageID,
        directory: session.directory,
        session: sessionID,
        time: Date.now(),
        viewed: viewedInCurrentSession(session.directory, sessionID),
      })
    })
  }

  const unsub = serverSDK().event.listen((e) => {
    const event = e.details
    if (event.type === "session.deleted" || event.type === "session.updated" || event.type === "session.created") {
      const session = event.properties.info
      const previous = lifecycles.get(session.id)
      if (event.type === "session.deleted" || session.time.archived != null) {
        lifecycles.set(session.id, { status: event.type === "session.deleted" || previous?.status === "deleted" ? "deleted" : "archived" })
        markSessionViewed(session.id)
      } else if (previous?.status === "archived" || (previous?.status === "deleted" && event.type === "session.created")) {
        lifecycles.set(session.id, { status: "active" })
      }
      return
    }
    if (event.type === "session.next.text.delta" && event.properties.delta.trim()) {
      handleMessage(e.name, event.properties.sessionID, event.properties.assistantMessageID)
      return
    }
    if (event.type === "session.next.text.ended" && event.properties.text.trim()) {
      handleMessage(e.name, event.properties.sessionID, event.properties.assistantMessageID)
      return
    }
    if (
      event.type === "message.updated" &&
      event.properties.info.role === "assistant" &&
      event.properties.info.time.completed
    ) {
      handleMessage(e.name, event.properties.info.sessionID, event.properties.info.id)
      return
    }
    if (event.type !== "session.idle" && event.type !== "session.error") return

    const directory = e.name
    const time = Date.now()
    if (event.type === "session.idle") {
      handleSessionIdle(directory, event, time)
      return
    }
    handleSessionError(directory, event, time)
  })
  onCleanup(() => {
    meta.disposed = true
    unsub()
  })

  return {
    ready,
    session: {
      all(session: string) {
        return index.session.all[session] ?? empty
      },
      unseen(session: string) {
        return index.session.unseen[session] ?? empty
      },
      unseenCount(session: string) {
        return index.session.unseenCount[session] ?? 0
      },
      unseenHasError(session: string) {
        return index.session.unseenHasError[session] ?? false
      },
      markViewed: markSessionViewed,
    },
    project: {
      markNoticesViewed,
      all(directory: string) {
        return index.project.all[historyDirectoryKey(directory)] ?? empty
      },
      unseen(directory: string) {
        return index.project.unseen[historyDirectoryKey(directory)] ?? empty
      },
      unseenCount(directory: string) {
        return index.project.unseenCount[historyDirectoryKey(directory)] ?? 0
      },
      unseenHasError(directory: string) {
        return index.project.unseenHasError[historyDirectoryKey(directory)] ?? false
      },
      markViewed(path: string) {
        const directory = historyDirectoryKey(path)
        const unseen = index.project.unseen[directory] ?? empty
        if (!unseen.length) return

        const sessions = [
          ...new Set(unseen.filter(hasSession).map(n => n.session)),
        ]
        batch(() => {
          setStore("list", n => !!n.directory && historyDirectoryKey(n.directory) === directory && !n.viewed, "viewed", true)
          updateUnseen("project", directory, [])
          sessions.forEach((session) => {
            const next = (index.session.unseen[session] ?? empty).filter(
              (n) => !n.directory || historyDirectoryKey(n.directory) !== directory,
            )
            updateUnseen("session", session, next)
          })
        })
      },
    },
  }
}
