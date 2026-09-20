import type { WebContents } from "electron"

export function registerRendererNavigation(
  contents: Pick<WebContents, "on" | "setWindowOpenHandler">,
  trustedUrl: (url: string) => boolean,
) {
  // External pages must never inherit this window's privileged preload.
  contents.on("will-navigate", (event, url) => {
    if (!trustedUrl(url)) event.preventDefault()
  })
  contents.on("will-redirect", (event, url) => {
    if (!trustedUrl(url)) event.preventDefault()
  })
  // Renderer external links already use the explicit system-browser IPC.
  contents.setWindowOpenHandler(() => ({ action: "deny" }))
}
