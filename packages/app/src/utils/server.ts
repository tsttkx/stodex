import { createStodexClient } from "@stodex-ai/sdk/v2/client"
import type { ServerConnection } from "@/context/server"
import { decode64 } from "@/utils/base64"
import { webMetadataFetch } from "./web-metadata-fetch"

export function authTokenFromCredentials(input: { username?: string; password: string }) {
  return btoa(
    Array.from(new TextEncoder().encode(`${input.username ?? "stodex"}:${input.password}`), (byte) =>
      String.fromCharCode(byte),
    ).join(""),
  )
}

export function authFromToken(token: string | null) {
  const decoded = decode64(token ?? undefined)
  if (!decoded) return
  const separator = decoded.indexOf(":")
  if (separator === -1) return
  return {
    username: decoded.slice(0, separator) || "stodex",
    password: decoded.slice(separator + 1),
  }
}

export function webAuth(serverUrl: string, search: string) {
  const token = new URLSearchParams(search).get("auth_token")
  const auth = authFromToken(token)
  const key = `stodex.web-auth:${serverUrl}`
  try {
    if (token === null) return authFromToken(sessionStorage.getItem(key))
    if (auth) sessionStorage.setItem(key, token)
    else sessionStorage.removeItem(key)
  } catch {
    // A blocked browser store must not prevent the original authenticated link from opening.
  }
  return auth
}

export function createSdkForServer({
  server,
  ...config
}: Omit<NonNullable<Parameters<typeof createStodexClient>[0]>, "baseUrl"> & {
  server: ServerConnection.HttpBase
}) {
  const auth = (() => {
    if (!server.password) return
    return {
      Authorization: `Basic ${authTokenFromCredentials({ username: server.username, password: server.password })}`,
    }
  })()

  return createStodexClient({
    ...config,
    fetch: config.fetch ?? webMetadataFetch,
    // API authentication is explicit and scoped to this server. Browser-managed
    // Basic auth would turn a background 401 into a blocking native login dialog.
    credentials: "omit",
    headers: {
      ...(config.headers instanceof Headers || Array.isArray(config.headers)
        ? Object.fromEntries(new Headers(config.headers).entries())
        : config.headers),
      ...auth,
    },
    baseUrl: server.url,
  })
}
