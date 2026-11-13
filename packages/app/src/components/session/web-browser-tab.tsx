import { createEffect, onCleanup, Show } from "solid-js"
import { createStore } from "solid-js/store"
import type { BrowserAction, BrowserNotice } from "@stodex-ai/schema/sidebar-browser"
import { Icon } from "@stodex-ai/ui/icon"
import { useLanguage } from "@/context/language"
import { authTokenFromCredentials, webAuth } from "@/utils/server"
import { WebLoading } from "../web-loading"
import "./web-browser-tab.css"

const [locations, setLocation] = createStore<Record<string, { title: string; url: string } | undefined>>({})
export const browserLocation = (tab: string) => locations[tab]

export function BrowserTabIcon(props: { tab: string }) {
  const [state, set] = createStore({ failed: "" })
  const icon = () => (locations[props.tab]?.url ? new URL("/favicon.ico", locations[props.tab]!.url).href : "")
  return (
    <Show
      when={icon() && state.failed !== icon()}
      fallback={
        <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" aria-hidden="true">
          <circle cx="8" cy="8" r="6.3" />
          <ellipse cx="8" cy="8" rx="2.6" ry="6.3" />
          <path d="M2 8h12" />
        </svg>
      }
    >
      <img
        width="14"
        height="14"
        referrerpolicy="no-referrer"
        alt=""
        src={icon()}
        onError={() => set("failed", icon())}
      />
    </Show>
  )
}

export function WebBrowserTab(props: { tab: string }) {
  const lang = useLanguage()
  const [state, set] = createStore({
    url: "",
    address: "",
    editing: false,
    back: false,
    forward: false,
    loading: false,
    error: "",
    painted: false,
    menu: false,
  })
  let socket: WebSocket | undefined
  let ready = false
  let pending = ""
  let surface!: HTMLDivElement
  let field!: HTMLInputElement
  let keyboard!: HTMLTextAreaElement
  let canvas!: HTMLCanvasElement
  let nextFrame: Blob | undefined
  let painting = false
  const paint = async (ws: WebSocket) => {
    if (painting) return
    painting = true
    try {
      while (nextFrame && socket === ws) {
        const data = nextFrame
        nextFrame = undefined
        const bitmap = await createImageBitmap(data)
        if (socket === ws) {
          if (canvas.width !== bitmap.width) canvas.width = bitmap.width
          if (canvas.height !== bitmap.height) canvas.height = bitmap.height
          canvas.getContext("2d")?.drawImage(bitmap, 0, 0)
          set("painted", true)
        }
        bitmap.close()
      }
    } finally {
      painting = false
    }
  }
  let frame = 0
  let latestMove: BrowserAction | undefined
  const held = new Set<string>()
  const send = (action: BrowserAction) => {
    if (ready && socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify(action))
  }
  const resize = () => {
    if (!surface?.clientWidth || !surface.clientHeight) return
    send({ type: "resize", width: Math.min(4096, surface.clientWidth), height: Math.min(4096, surface.clientHeight) })
  }
  createEffect(() => {
    const observer = new ResizeObserver(resize)
    observer.observe(surface)
    onCleanup(() => observer.disconnect())
  })
  const connect = () => {
    const endpoint = new URL("/native/browser", window.location.href)
    // Native actions belong to this Web origin, even when the selected SDK
    // targets another server. Reuse only this origin's existing Web login.
    const auth = webAuth(endpoint.origin, window.location.search)
    if (auth) endpoint.searchParams.set("auth_token", authTokenFromCredentials(auth))
    endpoint.protocol = endpoint.protocol === "https:" ? "wss:" : "ws:"
    const ws = new WebSocket(endpoint)
    socket = ws
    ws.onmessage = ({ data }) => {
      if (socket !== ws) return
      if (data instanceof Blob) {
        nextFrame = data
        void paint(ws).catch(() => set("error", lang.t("web.browser.disconnected")))
        return
      }
      const message: BrowserNotice = JSON.parse(data)
      if (message.type === "error") {
        set({ loading: false, error: message.text })
        if (!ready) ws.close()
        return
      }
      if (message.type === "copy") {
        if (message.text) void navigator.clipboard.writeText(message.text).catch(() => {})
        return
      }
      if (message.type !== "location") return
      if (!ready) {
        ready = true
        resize()
      }
      if (pending) {
        const url = pending
        pending = ""
        send({ type: "navigate", url })
        return
      }
      if (!/^https?:\/\//i.test(message.url)) return
      setLocation(props.tab, { title: message.title || new URL(message.url).hostname, url: message.url })
      set({
        url: message.url,
        back: message.back,
        forward: message.forward,
        loading: false,
        error: "",
        ...(!state.editing ? { address: message.url } : {}),
      })
    }
    ws.onclose = () => {
      if (socket !== ws) return
      socket = undefined
      ready = false
      set({ loading: false, back: false, forward: false, error: state.error || lang.t("web.browser.disconnected") })
    }
  }
  const navigate = () => {
    const input = state.address.trim()
    const value = /^(?:localhost|127(?:\.\d{1,3}){3}|\[::1\])(?::\d+)?(?:[/?#]|$)/i.test(input)
      ? "http://" + input
      : input
    const url = URL.canParse(value)
      ? new URL(value)
      : URL.canParse("https://" + input)
        ? new URL("https://" + input)
        : undefined
    if (!input || !url || !["http:", "https:"].includes(url.protocol) || url.username || url.password) {
      set("error", lang.t("session.workbench.invalidAddress"))
      return
    }
    field.blur()
    set({ address: url.href, editing: false, error: "", loading: true, menu: false })
    if (ready) {
      send({ type: "navigate", url: url.href })
      return
    }
    pending = url.href
    if (!socket) connect()
  }
  const point = (event: MouseEvent) => {
    const box = surface.getBoundingClientRect()
    return { x: event.clientX - box.left, y: event.clientY - box.top }
  }
  const pointer = (event: MouseEvent, type: "move" | "down" | "up") => {
    const action: BrowserAction = {
      type,
      ...point(event),
      button: event.button === 1 ? "middle" : event.button === 2 ? "right" : "left",
      clicks: Math.min(3, Math.max(1, event.detail)),
    }
    if (type === "move") {
      latestMove = action
      if (!frame)
        frame = requestAnimationFrame(() => {
          frame = 0
          if (latestMove) send(latestMove)
          latestMove = undefined
        })
      return
    }
    latestMove = undefined
    if (type === "down") keyboard.focus({ preventScroll: true })
    event.preventDefault()
    send(action)
  }
  const release = () => {
    for (const key of held) send({ type: "keyup", key })
    held.clear()
  }
  const onKey = (event: KeyboardEvent) => {
    if (event.isComposing || event.key === "Process" || event.key === "Dead") return
    const mod = event.ctrlKey || event.metaKey
    if (mod && event.key.toLowerCase() === "v") return
    if (mod && event.key.toLowerCase() === "c") {
      event.preventDefault()
      send({ type: "copy" })
      return
    }
    if (event.key.length === 1 && !mod && !event.altKey) return
    const key = event.code || event.key
    event.preventDefault()
    event.stopPropagation()
    held.add(key)
    send({ type: "keydown", key })
  }
  onCleanup(() => {
    const old = socket
    socket = undefined
    old?.close()
    nextFrame = undefined
    if (frame) cancelAnimationFrame(frame)
    setLocation(props.tab, undefined)
  })
  return (
    <section class="web-browser-tab" data-component="web-browser-tab">
      <form
        class="sidebar-browser-toolbar"
        onSubmit={(event) => {
          event.preventDefault()
          navigate()
        }}
      >
        <div class="sidebar-browser-group">
          <button
            type="button"
            aria-label={lang.t("web.browser.back")}
            title={lang.t("web.browser.back")}
            disabled={!state.back}
            onClick={() => send({ type: "back" })}
          >
            <Icon name="arrow-left" size="small" />
          </button>
          <button
            type="button"
            aria-label={lang.t("web.browser.forward")}
            title={lang.t("web.browser.forward")}
            disabled={!state.forward}
            onClick={() => send({ type: "forward" })}
          >
            <Icon name="arrow-right" size="small" />
          </button>
          <button
            type="button"
            aria-label={lang.t("web.browser.reload")}
            title={lang.t("web.browser.reload")}
            disabled={!state.url}
            onClick={() => send({ type: "reload" })}
          >
            <svg width="15" height="15" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.45">
              <path d="M16.5 4v4h-4M3.5 16v-4h4M16 8a6 6 0 0 0-10.3-2M4 12a6 6 0 0 0 10.3 2" />
            </svg>
          </button>
        </div>
        <div class="sidebar-browser-location">
          <input
            ref={field}
            aria-label={lang.t("session.workbench.address")}
            placeholder={lang.t("web.browser.addressHint")}
            value={!state.editing && state.url && !state.loading ? new URL(state.url).host : state.address}
            onFocus={() => {
              set({ editing: true, address: state.url || state.address })
              queueMicrotask(() => field.select())
            }}
            onBlur={() => set("editing", false)}
            onInput={(e) => set({ address: e.currentTarget.value, error: "" })}
            onKeyDown={(e) => {
              if (e.key === "Escape") {
                field.blur()
                set("address", state.url)
              }
            }}
          />
          <button type="submit" class="sidebar-browser-go" aria-label={lang.t("session.workbench.go")}>
            <Icon name="arrow-right" size="small" />
          </button>
        </div>
        <button
          type="button"
          class="sidebar-browser-more"
          aria-label={lang.t("common.moreOptions")}
          aria-expanded={state.menu}
          onClick={() => set("menu", !state.menu)}
        >
          •••
        </button>
        <Show when={state.menu}>
          <div class="sidebar-browser-menu">
            <button
              type="button"
              disabled={!state.url}
              onClick={() => {
                void navigator.clipboard.writeText(state.url)
                set("menu", false)
              }}
            >
              {lang.t("session.share.copy.copyLink")}
            </button>
            <a
              href={state.url || undefined}
              target="_blank"
              rel="noopener noreferrer"
              onClick={() => set("menu", false)}
            >
              {lang.t("session.workbench.external")}
            </a>
          </div>
        </Show>
      </form>
      <Show when={state.error}>
        <p class="sidebar-browser-error" role="alert">
          {state.error}
          <button type="button" onClick={navigate}>
            {lang.t("web.connection.retry")}
          </button>
        </p>
      </Show>
      <div
        ref={surface}
        class="sidebar-browser-surface"
        aria-label={lang.t("session.workbench.browser")}
        on:mousedown={(e) => pointer(e, "down")}
        on:mouseup={(e) => pointer(e, "up")}
        on:mousemove={(e) => pointer(e, "move")}
        on:auxclick={(e) => e.preventDefault()}
        on:contextmenu={(e) => e.preventDefault()}
        on:wheel={(e) => {
          e.preventDefault()
          const scale = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? surface.clientHeight : 1
          send({ type: "wheel", ...point(e), dx: e.deltaX * scale, dy: e.deltaY * scale })
        }}
      >
        <canvas
          ref={canvas}
          hidden={!state.painted}
          class="sidebar-browser-frame"
          aria-label={browserLocation(props.tab)?.title || lang.t("session.workbench.browser")}
        />
        <Show when={!state.painted && !state.loading && !state.error}>
          <p class="web-browser-empty">{lang.t("web.browser.addressHint")}</p>
        </Show>
        <Show when={state.loading}>
          <div class="sidebar-browser-loading">
            <WebLoading />
          </div>
        </Show>
        <textarea
          ref={keyboard}
          class="sidebar-browser-keyboard"
          aria-label={lang.t("web.browser.keyboard")}
          autocapitalize="off"
          autocomplete="off"
          onKeyDown={onKey}
          onKeyUp={(e) => {
            const key = e.code || e.key
            if (held.delete(key)) {
              e.stopPropagation()
              send({ type: "keyup", key })
            }
          }}
          onBlur={release}
          onInput={(e) => {
            if (e.isComposing) return
            const text = e.currentTarget.value
            if (text) send({ type: "text", text })
            e.currentTarget.value = ""
          }}
          onCompositionEnd={(e) => {
            const el = e.currentTarget
            queueMicrotask(() => {
              if (el.value) send({ type: "text", text: el.value })
              el.value = ""
            })
          }}
        />
      </div>
    </section>
  )
}
