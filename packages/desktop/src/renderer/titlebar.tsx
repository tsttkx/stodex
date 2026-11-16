import { createEffect, onCleanup, onMount } from "solid-js"
import { createStore } from "solid-js/store"
import { Portal } from "solid-js/web"
import { useDialog } from "@stodex-ai/ui/context/dialog"
import { useTheme } from "@stodex-ai/ui/theme/context"
import { webviewZoom } from "./webview-zoom"

export function DesktopTitlebar(props: { os?: string }) {
  if (props.os !== "windows" && props.os !== "macos") return null
  const theme = useTheme()
  const dialog = useDialog()
  const controls = (navigator as Navigator & { windowControlsOverlay?: EventTarget & { visible: boolean } })
    .windowControlsOverlay
  const [state, setState] = createStore({
    title: document.title,
    visible: controls?.visible ?? true,
    fullscreen: false,
    color: "",
  })
  const shown = () => state.visible && !state.fullscreen
  const icon = new URL("./favicon-v3.svg", document.baseURI).href
  onMount(() => {
    document.documentElement.dataset.nativeTitlebar = props.os
    const observer = new MutationObserver(() => setState("title", document.title))
    observer.observe(document.head, { childList: true, subtree: true, characterData: true })
    const update = () => setState("visible", controls?.visible ?? true)
    controls?.addEventListener("geometrychange", update)
    const observed = { event: false }
    const stop = window.api.onWindowFullscreenChanged((fullscreen) => {
      observed.event = true
      setState("fullscreen", fullscreen)
    })
    void window.api.getWindowFullscreen().then((fullscreen) => {
      if (!observed.event) setState("fullscreen", fullscreen)
    })
    onCleanup(() => {
      observed.event = true
      stop()
      observer.disconnect()
      controls?.removeEventListener("geometrychange", update)
      delete document.documentElement.dataset.nativeTitlebar
      document.documentElement.style.removeProperty("--native-titlebar-height")
      document.documentElement.style.removeProperty("--native-titlebar-zoom")
    })
  })
  createEffect(() => {
    document.documentElement.style.setProperty(
      "--native-titlebar-height",
      `${shown() ? (props.os === "macos" ? 40 : 24) / webviewZoom() : 0}px`,
    )
    document.documentElement.style.setProperty("--native-titlebar-zoom", String(webviewZoom()))
  })
  createEffect(() => {
    const mode = theme.mode()
    const scheme = theme.colorScheme()
    theme.themeId()
    dialog.active
    // Sample the final scrim color once per dialog/theme change, never per message.
    const frame = requestAnimationFrame(() => {
      const canvas = document.createElement("canvas")
      canvas.width = canvas.height = 1
      const context = canvas.getContext("2d", { willReadFrequently: true })!
      context.fillStyle = getComputedStyle(document.documentElement).getPropertyValue("--background-base").trim()
      context.fillRect(0, 0, 1, 1)
      document.querySelectorAll<HTMLElement>('[data-component="dialog-overlay"]').forEach((overlay) => {
        if (!overlay.getClientRects().length) return
        context.fillStyle = getComputedStyle(overlay).backgroundColor
        context.fillRect(0, 0, 1, 1)
      })
      const color = `#${Array.from(context.getImageData(0, 0, 1, 1).data.slice(0, 3), (value) => value.toString(16).padStart(2, "0")).join("")}`
      setState("color", color)
      void window.api.setTitlebar({ mode, scheme, color })
    })
    onCleanup(() => cancelAnimationFrame(frame))
  })
  return (
    <Portal>
      <div
        class="desktop-titlebar"
        data-component="desktop-titlebar"
        data-os={props.os}
        data-visible={shown()}
        data-dimmed={!!dialog.active}
        data-caption-color={state.color}
        aria-hidden="true"
      >
        <div class="desktop-titlebar-caption">
          <img src={icon} alt="" />
          <span>{state.title}</span>
        </div>
      </div>
    </Portal>
  )
}
