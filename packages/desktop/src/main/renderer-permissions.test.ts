import { expect, test } from "bun:test"
import type { Session, WebContents } from "electron"
import { registerRendererPermissions } from "./renderer-permissions"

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
  registerRendererPermissions(
    session,
    (url) => url?.startsWith("oc://renderer/") === true,
    (contents) => !!contents && windows.has(contents.id),
  )
  for (const id of [1, 2, 3]) {
    const contents = { id } as WebContents
    for (const url of ["oc://renderer/index.html", "https://other.example/"]) {
      const expected = id !== 3 && url.startsWith("oc://renderer/")
      const details = { requestingUrl: url, isMainFrame: true }
      handlers.request!(contents, "clipboard-sanitized-write", (allowed) => expect(allowed).toBe(expected), details)
      expect(handlers.check!(contents, "notifications", new URL(url).origin, details)).toBe(expected)
      expect(handlers.check!(contents, "media", new URL(url).origin, details)).toBe(false)
    }
  }
  windows.delete(1)
  expect(handlers.check!({ id: 2 } as WebContents, "notifications", "oc://renderer/index.html", {
    requestingUrl: "https://other.example/", isMainFrame: false,
  })).toBe(false)
  expect(handlers.check!({ id: 1 } as WebContents, "notifications", "oc://renderer", {})).toBe(false)
  expect(handlers.check!(null, "notifications", "oc://renderer", {})).toBe(false)
})
