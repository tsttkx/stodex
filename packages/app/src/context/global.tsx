import { createSimpleContext } from "@stodex-ai/ui/context"
import { batch, createEffect, createMemo, createRoot } from "solid-js"
import { createStore } from "solid-js/store"
import { createServerProjects, RECENTLY_CLOSED_DISPLAY_LIMIT, ServerConnection, useServer } from "./server"
import { pathKey } from "@/utils/path-key"
import { projectMetadata } from "@/utils/project-metadata"
import { useServerHealth } from "@/utils/server-health"
import { createServerSdkContext, type ServerSDK } from "./server-sdk"
import { createServerSyncContext } from "./server-sync"
import { getOwner } from "solid-js/web"
import { QueryClient } from "@tanstack/solid-query"
import type { ServerScope } from "@/utils/server-scope"
import { createWebSessionConnections } from "@/utils/web-session-connections"
import { authFromToken } from "@/utils/server"
import { ScopedKey } from "@/utils/server-scope"

export const { use: useGlobal, provider: GlobalProvider } = createSimpleContext({
  name: "Global",
  init: () => {
    const webSessions = createWebSessionConnections()
    const server = useServer()
    const serverHealth = useServerHealth(
      () => server.list,
      () => true,
    )
    const [store, setStore] = createStore({
      settings: {
        serverKey: undefined as ServerConnection.Key | undefined,
      },
    })

    const settingsServer = createMemo(() => {
      const list = server.list
      return list.find((conn) => ServerConnection.key(conn) === store.settings.serverKey) ?? list[0]
    })

    createEffect(() => {
      const conn = settingsServer()
      const key = conn ? ServerConnection.key(conn) : undefined
      if (store.settings.serverKey !== key) setStore("settings", "serverKey", key)
    })

    const serverCtxs = new Map<
      ServerConnection.Key,
      { dispose: () => void; serverCtx: ReturnType<typeof createServerCtx> }
    >()

    const owner = getOwner()
    const connections = new Map<string, Promise<ServerCtx>>()

    const ensureServerCtx = (conn: ServerConnection.Any) => {
      const key = ServerConnection.key(conn)
      const existing = serverCtxs.get(key)
      if (existing) return existing.serverCtx
      const root = createRoot((dispose) => {
        const serverCtx = createServerCtx(conn, server.scope(key), server.projects.forServer(key))
        return { dispose, serverCtx }
      }, owner as any)
      serverCtxs.set(key, root)
      return root.serverCtx
    }

    createMemo(() => {
      for (const conn of server.list) {
        ensureServerCtx(conn)
      }
    })

    createEffect(() => {
      for (const [key] of serverCtxs) {
        if (!server.list.find((conn) => ServerConnection.key(conn) === key)) {
          const { dispose } = serverCtxs.get(key)!
          dispose()
          serverCtxs.delete(key)
        }
      }
    })

    return {
      webSessions: {
        ...webSessions,
        connect(source: ServerSDK, id: string, force = false): Promise<ServerCtx> {
          if (!force && webSessions.ready(source, id)) return Promise.resolve(ensureServerCtx(source.server))
          const key = ScopedKey.from(source.scope, id)
          const pending = connections.get(key)
          if (pending) return pending
          const request = source.client.webConnection
            .connect({ sessionID: id }, { signal: AbortSignal.timeout(70_000), throwOnError: false })
            .then((result) => {
              if (result.response.status !== 404 && result.error)
                throw new Error("Could not connect to this session. Retry the connection.")
              const target = result.response.status === 404 ? undefined : result.data?.connection
              if (!target || target.url === source.url) {
                webSessions.remember(source, source, id)
                return ensureServerCtx(source.server)
              }
              const auth = authFromToken(target.authorization.replace(/^Basic\s+/i, ""))
              if (!auth || !URL.canParse(target.url)) throw new Error("Invalid local session connection")
              // Register the execution owner without remounting the shared navigation shell.
              const connection = server.add({ type: "http", http: { url: target.url, ...auth } }, { activate: false })
              if (!connection) throw new Error("Could not select the session server")
              const context = ensureServerCtx(connection)
              const previousContext = ensureServerCtx(source.server)
              const previous = previousContext.sync.session
              // Seed before resolving the shared connection promise: the route and
              // first submission both resume from it, in either order.
              batch(() => {
                const title = previousContext.queryClient.getQueryData<string>(["web-session-display-title", id])
                if (title) context.queryClient.setQueryData(["web-session-display-title", id], title)
                const info = previous.get(id)
                if (info) context.sync.session.remember(info)
                for (const message of previous.data.message[id] ?? []) {
                  if (!previous.optimistic.has(id, message.id)) continue
                  context.sync.session.optimistic.add({
                    sessionID: id,
                    message,
                    parts: previous.parts(message.id),
                  })
                }
                const status = previous.data.session_status[id]
                // Stores merge nested updates in place. Sharing this proxy would
                // let source cleanup also turn the execution owner's status idle.
                if (status) context.sync.session.set("session_status", id, { ...status })
              })
              webSessions.remember(source, context.sdk, id)
              return context
            })
            .finally(() => connections.delete(key))
          connections.set(key, request)
          return request
        },
      },
      servers: {
        list: () => server.list,
        health: serverHealth,
      },
      settings: {
        server: {
          get key() {
            return store.settings.serverKey
          },
          selected: settingsServer,
          set(key: ServerConnection.Key) {
            if (store.settings.serverKey !== key) setStore("settings", "serverKey", key)
          },
        },
      },
      ensureServerCtx(conn: ServerConnection.Any) {
        return ensureServerCtx(conn)
      },
    }
  },
})

function createServerCtx(
  conn: ServerConnection.Any,
  scope: ServerScope,
  projects: ReturnType<typeof createServerProjects>,
) {
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: {
        refetchOnReconnect: false,
        refetchOnMount: false,
        refetchOnWindowFocus: false,
      },
    },
  })
  const sdk = createServerSdkContext(conn, scope)
  const sync = createServerSyncContext(sdk)

  function enrich(project: { worktree: string; expanded: boolean }) {
    const [childStore] = sync.child(project.worktree, { bootstrap: false })
    const metadata = projectMetadata(project.worktree, sync.data.project, childStore.project)

    // Preserve local icon override from per-workspace localStorage cache (childStore.icon).
    // Without this, different subdirectories of the same git repo would share the same
    // icon from the database instead of using their individual overrides.
    const base = { ...metadata, ...project, name: childStore.projectMeta?.name ?? metadata?.name }
    if (childStore.icon) {
      return { ...base, icon: { ...base.icon, override: childStore.icon } }
    }
    return base
  }

  const projectsList = createMemo(() => projects.list().map(enrich))
  const recentlyClosedList = createMemo(() => {
    const known = new Set(sync.data.project.map((project) => pathKey(project.worktree)))
    return projects
      .recentlyClosed()
      .filter((worktree) => known.has(pathKey(worktree)))
      .slice(0, RECENTLY_CLOSED_DISPLAY_LIMIT)
      .map((worktree) => enrich({ worktree, expanded: false }))
  })

  const isLocal =
    (conn?.type === "sidecar" && conn.variant === "base") || (conn?.type === "http" && isLocalHost(conn.http.url))

  return {
    queryClient,
    sdk,
    sync,
    isLocal,
    projects: {
      ...projects,
      list: projectsList,
      recentlyClosed: recentlyClosedList,
    },
  }
}

export type ServerCtx = ReturnType<typeof createServerCtx>

function isLocalHost(url: string) {
  const host = url.replace(/^https?:\/\//, "").split(":")[0]
  if (host === "localhost" || host === "127.0.0.1") return "local"
}
