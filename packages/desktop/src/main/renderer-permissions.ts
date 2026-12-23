import type { IpcMainInvokeEvent, Session, WebContents } from "electron"

const permissions = new Set(["clipboard-sanitized-write", "notifications"])

export function isTrustedRendererFrame(
  event: Pick<IpcMainInvokeEvent, "sender" | "senderFrame">,
  trustedUrl: (url?: string) => boolean,
  registeredWindow: (contents: WebContents | null) => boolean,
) {
  const frame = event.senderFrame
  return !!frame && registeredWindow(event.sender) && frame === event.sender.mainFrame && trustedUrl(frame.url)
}

export function registerRendererPermissions(
  session: Pick<Session, "setPermissionRequestHandler" | "setPermissionCheckHandler">,
  trustedUrl: (url?: string) => boolean,
  registeredWindow: (contents: WebContents | null) => boolean,
  mainRendererUrl: string,
) {
  const canPresentFullscreen = (contents: WebContents | null, details: { requestingUrl?: string; isMainFrame: boolean }) =>
    !!contents && details.isMainFrame && details.requestingUrl === mainRendererUrl &&
    registeredWindow(contents) && contents.mainFrame.url === mainRendererUrl && trustedUrl(mainRendererUrl)

  // Main windows share a session. Its callbacks must recognize every live window.
  session.setPermissionRequestHandler((contents, permission, callback, details) => {
    if (permission === "fullscreen") return callback(canPresentFullscreen(contents, details))
    callback(permissions.has(permission) && registeredWindow(contents) && trustedUrl(details.requestingUrl))
  })
  session.setPermissionCheckHandler((contents, permission, origin, details) => {
    if (permission === "fullscreen") return trustedUrl(origin) && canPresentFullscreen(contents, details)
    if (!permissions.has(permission) || !registeredWindow(contents)) return false
    return trustedUrl(details.requestingUrl ?? origin)
  })
}
export function isMainDocument(input: string | undefined, main: string) {
  if (!input || !URL.canParse(input)) return false
  const target = new URL(input)
  target.search = ""
  target.hash = ""
  return target.href === main
}
