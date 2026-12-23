import { createContext, createEffect, createMemo, createRenderEffect, on, onCleanup, Show, useContext, type ParentProps } from "solid-js"
import { createStore } from "solid-js/store"
import { useParams } from "@solidjs/router"
import { ServerSDKProvider, useServerSDK } from "@/context/server-sdk"
import { ServerSyncProvider } from "@/context/server-sync"
import type { ServerConnection } from "@/context/server"
import { isWebInterface, usePlatform } from "@/context/platform"
import { useGlobal } from "@/context/global"
import { webDirectoryStatus } from "@/utils/web-directory-status"
import { WebSessionConnectionError } from "@/utils/web-session-connect"
import { useLanguage } from "@/context/language"
import { WebLoading } from "./web-loading"
import { isTransientError } from "@stodex-ai/core/util/retry"

const TransportContext = createContext({ ready: (): boolean => true, failed: (): boolean => false, retry: () => {} })

export function useWebSessionTransport() {
  return useContext(TransportContext)
}

export function WebSessionConnectionNotice() {
  const transport = useWebSessionTransport()
  const language = useLanguage()
  return (
    <Show when={!transport.ready()}>
      <div
        class="flex items-center justify-center gap-3 py-6 text-text-weak"
        role={transport.failed() ? "alert" : "status"}
      >
        <Show
          when={transport.failed()}
          fallback={<WebLoading label={language.t("web.connection.sessionConnecting")} />}
        >
          <span>{language.t("web.connection.failed")}</span>
        </Show>
        <Show when={transport.failed()}>
          <button onClick={() => transport.retry()}>{language.t("web.connection.retry")}</button>
        </Show>
      </div>
    </Show>
  )
}

/** Load shared durable history immediately; only execution waits for its owning host. */
export function WebSessionTransport(props: ParentProps) {
  const params = useParams()
  const sdk = useServerSDK()
  const platform = usePlatform()
  const global = useGlobal()
  const key = createMemo(() => (isWebInterface(platform) && params.id ? `${sdk().scope}/${params.id}` : ""))
  const availability = createMemo(() => {
    if (!key()) return
    const context = global.ensureServerCtx(sdk().server)
    const info = context.sync.session.get(params.id!)
    if (!info) return
    return webDirectoryStatus(context.sync.child(info.directory)[0].path, info.directory)
  })
  // Only a missing directory needs admission to unlock its saved history host.
  // Ordinary stream reconnects must not schedule an extra ownership handshake.
  const admittedOwner = createMemo(() =>
    availability() === "missing" ? global.webSessions.owner(sdk(), params.id!) : undefined,
  )
  const [state, setState] = createStore({
    key: "",
    status: "connecting" as "connecting" | "ready" | "failed",
    retry: 0,
    retryable: false,
    owner: undefined as ServerConnection.Any | undefined,
  })
  const server = () => (state.key === key() && state.owner) || sdk().server
  // Connection is a prerequisite for the session UI. A lazy activity opened
  // during startup can suspend user effects past the directory becoming ready.
  createRenderEffect(
    on([key, () => state.retry, availability, admittedOwner], ([current]) => {
      if (!current) return
      // Reading saved history must not launch a host for a missing directory.
      if (availability() !== "available" && (availability() !== "missing" || !admittedOwner())) return
      const pending = new AbortController()
      onCleanup(() => pending.abort())
      const source = sdk()
      const id = params.id!
      const active = () => !pending.signal.aborted && current === key()
      const visible = global.ensureServerCtx(server()).sync.session
      const bind = async (destination: ServerConnection.Any) => {
        const next = global.ensureServerCtx(destination).sync.session
        if (next !== visible) {
          const displayedCount = () => visible.data.message[id]?.length ?? 0
          if (next.data.message[id] === undefined) await next.sync(id, { messageLimit: displayedCount() || undefined })
          // History can finish paging while the host connects. Keep that page
          // on screen until the owner has at least the same history window.
          let requested = 0
          while (
            active() &&
            next.history.more(id) &&
            (next.data.message[id]?.length ?? 0) < displayedCount() &&
            requested < displayedCount()
          ) {
            requested = displayedCount()
            await next.prefetch(id, requested)
          }
        }
        if (active()) setState({ key: current, status: "ready", owner: destination })
      }
      const cached = global.webSessions.destination(source, id)
      setState({
        key: current,
        status: "connecting",
        retryable: false,
        owner: state.key === current ? state.owner : undefined,
      })
      // A new draft's first send and this route must join the same handoff.
      const handoff =
        !state.retry && (cached || global.webSessions.ready(source, id))
          ? bind(cached ?? source.server)
          : global.webSessions.connect(source, id, state.retry > 0).then((target) => {
              if (active()) return bind(target.sdk.server)
            })
      void handoff.catch((error: unknown) => {
        if (active())
          setState({
            status: "failed",
            retryable: error instanceof WebSessionConnectionError ? error.retryable : isTransientError(error),
          })
      })
    }),
  )
  // A CLI host can exit while the Web server and the browser tab stay alive.
  // Re-resolve through the original server; never replay a user submission.
  const ownerSDK = createMemo(() => global.ensureServerCtx(server()).sdk)
  createEffect(
    on(
      () => [key(), ownerSDK(), ownerSDK().connection()] as const,
      ([current, owner, connection], prior) => {
        if (
          current &&
          state.status === "ready" &&
          owner !== sdk() &&
          prior?.[0] === current &&
          prior[1] === owner &&
          prior[2] === "connected" &&
          connection === "disconnected"
        )
          setState("retry", (value) => value + 1)
      },
    ),
  )
  // A failed handshake must not stay latched after the server comes back.
  // Authentication and validation failures still require an explicit Retry.
  createEffect(
    on(
      () => [key(), sdk().connection(), sdk().connectionEpoch()] as const,
      ([current, connection, epoch], previous) => {
        if (!previous || current !== previous[0] || connection !== "connected") return
        if (previous[1] === "connected" && previous[2] === epoch) return
        if (state.key === current && state.status === "failed" && state.retryable)
          setState("retry", (value) => value + 1)
      },
    ),
  )
  return (
    <TransportContext.Provider
      value={{
        ready: () =>
          !key() ||
          (!!availability() && availability() !== "available") ||
          (state.key === key() && state.status === "ready"),
        failed: () => state.key === key() && state.status === "failed",
        retry: () => {
          setState("retry", (value) => value + 1)
        },
      }}
    >
      <ServerSDKProvider server={server}>
        <ServerSyncProvider server={server}>{props.children}</ServerSyncProvider>
      </ServerSDKProvider>
    </TransportContext.Provider>
  )
}
