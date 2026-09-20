import type { Session, WebContents } from "electron"

const permissions = new Set(["clipboard-sanitized-write", "notifications"])

export function registerRendererPermissions(
  session: Pick<Session, "setPermissionRequestHandler" | "setPermissionCheckHandler">,
  trustedUrl: (url?: string) => boolean,
  registeredWindow: (contents: WebContents | null) => boolean,
) {
  // Main windows share a session. Its callbacks must recognize every live window.
  session.setPermissionRequestHandler((contents, permission, callback, details) => {
    callback(permissions.has(permission) && registeredWindow(contents) && trustedUrl(details.requestingUrl))
  })
  session.setPermissionCheckHandler((contents, permission, origin, details) => {
    if (!permissions.has(permission) || !registeredWindow(contents)) return false
    return trustedUrl(details.requestingUrl ?? origin)
  })
}
