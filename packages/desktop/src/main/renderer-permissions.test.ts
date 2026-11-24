import { expect, test } from "bun:test"
import type { Session, WebContents, WebFrameMain } from "electron"
import { isTrustedRendererFrame, registerRendererPermissions } from "./renderer-permissions"

test("privileged renderer IPC accepts only the registered window's trusted top frame", () => {
  const trusted = { url: "oc://renderer/index.html" } as WebFrameMain
  const embedded = { url: "oc://renderer/stodex-html-preview.html" } as WebFrameMain
  const foreign = { url: "https://other.example/" } as WebFrameMain
  const registered = { id: 1, mainFrame: trusted } as WebContents
  const allowed = (sender: WebContents, senderFrame: WebFrameMain | null) =>
    isTrustedRendererFrame(
      { sender, senderFrame },
      (value) => value?.startsWith("oc://renderer/") === true,
      (contents) => contents?.id === 1,
    )
  expect(allowed(registered, trusted)).toBe(true)
  expect(allowed(registered, embedded)).toBe(false)
  expect(allowed(registered, null)).toBe(false)
  expect(allowed({ id: 2, mainFrame: trusted } as WebContents, trusted)).toBe(false)
  expect(allowed({ id: 1, mainFrame: foreign } as WebContents, foreign)).toBe(false)
})

test("shared renderer permissions recognize all registered windows and reject foreign origins", () => {
  const handlers: {
    request?: Parameters<Session["setPermissionRequestHandler"]>[0]
    check?: Parameters<Session["setPermissionCheckHandler"]>[0]
  } = {}
  const session = {
    setPermissionRequestHandler: (handler: Parameters<Session["setPermissionRequestHandler"]>[0]) => {
      handlers.request = handler
    },
    setPermissionCheckHandler: (handler: Parameters<Session["setPermissionCheckHandler"]>[0]) => {
      handlers.check = handler
    },
  }
  const windows = new Set([1, 2])
  const mainRendererUrl = "oc://renderer/index.html"
  const embeddedRendererUrl = "oc://renderer/stodex-html-preview.html"
  registerRendererPermissions(
    session,
    (url) => url?.startsWith("oc://renderer/") === true,
    (contents) => !!contents && windows.has(contents.id),
    mainRendererUrl,
  )
  for (const id of [1, 2, 3]) {
    const contents = { id, mainFrame: { url: mainRendererUrl } } as WebContents
    for (const url of [mainRendererUrl, "https://other.example/"]) {
      const expected = id !== 3 && url.startsWith("oc://renderer/")
      const details = { requestingUrl: url, isMainFrame: true }
      handlers.request!(contents, "clipboard-sanitized-write", (allowed) => expect(allowed).toBe(expected), details)
      expect(handlers.check!(contents, "notifications", new URL(url).origin, details)).toBe(expected)
      expect(handlers.check!(contents, "media", new URL(url).origin, details)).toBe(false)
    }
    for (const [requestingUrl, isMainFrame] of [
      [mainRendererUrl, true], [mainRendererUrl, false], [embeddedRendererUrl, true], ["https://other.example/", true],
    ] as const) {
      const details = { requestingUrl, isMainFrame }
      const fullscreen = windows.has(id) && requestingUrl === mainRendererUrl && isMainFrame
      handlers.request!(contents, "fullscreen", (allowed) => expect(allowed).toBe(fullscreen), details)
      expect(handlers.check!(contents, "fullscreen", mainRendererUrl, details)).toBe(fullscreen)
      expect(handlers.check!(contents, "fullscreen", "https://other.example/", details)).toBe(false)
    }
  }
  const redirected = { id: 1, mainFrame: { url: embeddedRendererUrl } } as WebContents
  const mainFrame = { isMainFrame: true, requestingUrl: mainRendererUrl }
  handlers.request!(redirected, "fullscreen", (allowed) => expect(allowed).toBe(false), mainFrame)
  expect(handlers.check!(redirected, "fullscreen", mainRendererUrl, mainFrame)).toBe(false)
  expect(handlers.check!(null, "fullscreen", mainRendererUrl, mainFrame)).toBe(false)
  windows.delete(1)
  expect(handlers.check!({ id: 2 } as WebContents, "notifications", "oc://renderer/index.html", {
    requestingUrl: "https://other.example/", isMainFrame: false,
  })).toBe(false)
  expect(handlers.check!({ id: 1 } as WebContents, "notifications", "oc://renderer", {})).toBe(false)
  expect(handlers.check!(null, "notifications", "oc://renderer", {})).toBe(false)
})
