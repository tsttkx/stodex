import { createContext, createEffect, createMemo, on, onCleanup, Show, useContext, type ParentProps } from "solid-js"
import { createStore } from "solid-js/store"
import { useNavigate, useParams } from "@solidjs/router"
import { useServerSDK } from "@/context/server-sdk"
import { ServerConnection } from "@/context/server"
import { usePlatform } from "@/context/platform"
import { sessionHref } from "@/utils/session-route"
import { useGlobal } from "@/context/global"
import { useTabs } from "@/context/tabs"
import { createTabPromptState } from "@/context/prompt"
import { base64Encode } from "@stodex-ai/core/util/encode"
import { webDirectoryStatus } from "@/utils/web-directory-status"

const TransportContext = createContext({ ready: (): boolean => true, failed: (): boolean => false, retry: () => {} })

export function useWebSessionTransport() {
  return useContext(TransportContext)
}

export function WebSessionConnectionNotice() {
  const transport = useWebSessionTransport()
  return (
    <Show when={!transport.ready()}>
      <div
        class="flex items-center justify-center gap-3 py-6 text-text-weak"
        role={transport.failed() ? "alert" : "status"}
      >
        <span>{transport.failed() ? "Connection failed" : "Connecting to session…"}</span>
        <Show when={transport.failed()}>
          <button onClick={() => transport.retry()}>Retry</button>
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
  const navigate = useNavigate()
  const global = useGlobal()
  const tabs = useTabs()
  const key = createMemo(() => (platform.platform === "web" && params.id ? `${sdk().scope}/${params.id}` : ""))
  const availability = createMemo(() => {
    if (!key()) return
    const context = global.ensureServerCtx(sdk().server)
    const info = context.sync.session.get(params.id!)
    if (!info) return
    return webDirectoryStatus(context.sync.child(info.directory)[0].path, info.directory)
  })
  const [state, setState] = createStore({
    key: "",
    status: "connecting" as "connecting" | "ready" | "failed",
    retry: 0,
  })
  // This operation changes the route itself. Do not suspend that navigation
  // while waiting for the handoff, especially when history is already cached.
  createEffect(
    on([key, () => state.retry, availability], ([current]) => {
      if (!current) return
      // Reading saved history must not launch a host for a missing directory.
      if (availability() !== "available") return
      const pending = new AbortController()
      onCleanup(() => pending.abort())
      const source = sdk()
      const id = params.id!
      const active = () => !pending.signal.aborted && current === key()
      if (!state.retry && global.webSessions.ready(source, id)) {
        setState({ key: current, status: "ready" })
        return
      }
      setState({ key: current, status: "connecting" })
      // A new draft's first send and this route must join the same handoff.
      void global.webSessions
        .connect(source, id, state.retry > 0)
        .then(async (target) => {
          if (!active()) return
          if (target.sdk.scope === source.scope) {
            setState("status", "ready")
            return
          }
          const info = global.ensureServerCtx(source.server).sync.session.get(id)
          if (target.sync.session.data.message[id] === undefined) {
            await target.sync.session.sync(id)
            if (!active()) return
          }
          if (info) {
            const scope = { dir: base64Encode(info.directory), id }
            const previous = createTabPromptState(
              tabs,
              { type: "session", server: ServerConnection.key(source.server), sessionId: id },
              source.scope,
              scope,
            )
            const next = createTabPromptState(
              tabs,
              { type: "session", server: ServerConnection.key(target.sdk.server), sessionId: id },
              target.sdk.scope,
              scope,
            )
            await Promise.all([previous.ready.promise, next.ready.promise])
            if (!active()) return
            // A failed first send restores its draft on the source host. A
            // successful Retry must carry that draft to the authenticated owner.
            if (previous.dirty() && !next.dirty()) {
              next.set(previous.current(), previous.cursor())
              previous.context.items().forEach(next.context.add)
              previous.reset()
            }
          }
          navigate(sessionHref(ServerConnection.key(target.sdk.server), id), { replace: true })
        })
        .catch(() => {
          if (active()) setState("status", "failed")
        })
    }),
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
      {props.children}
    </TransportContext.Provider>
  )
}
