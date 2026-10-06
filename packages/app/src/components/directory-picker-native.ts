import type { StodexClient } from "@stodex-ai/sdk/v2/client"
import type { ServerConnection } from "@/context/server"
import { formatServerError } from "@/utils/server-errors"

export function localWebDirectoryPicker(server: ServerConnection.Any, browserURL: string) {
  if (server.type === "ssh" || (server.type === "sidecar" && server.variant === "wsl")) return false
  return [server.http.url, browserURL].every((input) => {
    if (!URL.canParse(input)) return false
    const url = new URL(input)
    return ["http:", "https:"].includes(url.protocol) && /^(localhost|127(?:\.\d{1,3}){3}|\[::1\])$/.test(url.hostname)
  })
}

/** Undefined means the host has no native picker; null means the user cancelled it. */
export async function pickNativeWebDirectory(
  client: StodexClient,
  input: { title?: string; start?: string; multiple?: boolean },
) {
  const available = await client.native.directoryPicker.available({ throwOnError: false })
  if (available.response.status === 404) return
  if (available.error)
    throw new Error(
      "message" in available.error
        ? available.error.message
        : formatServerError(
            available.error,
            undefined,
            `System folder selection failed (${available.response.status}).`,
          ),
    )
  if (!available.data?.available) return
  const result = await client.native.directoryPicker.open(input, { throwOnError: true })
  return result.data.paths
}
