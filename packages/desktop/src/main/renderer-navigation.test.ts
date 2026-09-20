import { expect, test } from "bun:test"
import { EventEmitter } from "node:events"
import type { WebContents } from "electron"
import { registerRendererNavigation } from "./renderer-navigation"

test("main window navigation stays in the renderer and popups cannot inherit its preload", () => {
  const contents = new EventEmitter() as WebContents
  const handlers: { open?: Parameters<WebContents["setWindowOpenHandler"]>[0] } = {}
  contents.setWindowOpenHandler = (handler) => { handlers.open = handler }
  registerRendererNavigation(contents, (value) => {
    if (!URL.canParse(value)) return false
    const url = new URL(value)
    return url.protocol === "oc:" && url.host === "renderer"
  })

  for (const name of ["will-navigate", "will-redirect"]) {
    for (const url of [
      "oc://renderer/index.html",
      "oc://renderer/session/123",
      "https://external.example",
      "oc://renderer.external.example",
      "file:///local.html",
      "data:text/html,external",
      "javascript:alert(1)",
    ]) {
      const event = { prevented: false, preventDefault() { this.prevented = true } }
      contents.emit(name, event, url)
      expect(event.prevented).toBe(!url.startsWith("oc://renderer/"))
    }
  }
  for (const url of ["https://external.example", "oc://renderer/index.html", "about:blank"]) {
    expect(handlers.open!({
      url, frameName: "", features: "", disposition: "new-window",
      referrer: { url: "", policy: "default" },
    })).toEqual({ action: "deny" })
  }
})
