import React, { useEffect, useState } from "react"
import { Link, Text } from "@anthropic/ink"
import { createStodexClient } from "@stodex-ai/sdk/v2/client"
import type { TuiInput } from "./types"
import { webUrl, webUrlLabel } from "./web-url"

export function WebConnectionStatus({
  input,
  sessionID,
  children,
}: {
  input: TuiInput
  sessionID?: string
  children: React.ReactNode
}) {
  const [status, setStatus] = useState<string>()
  const url = webUrl(input, sessionID)
  useEffect(() => {
    if (!url) return
    const abort = new AbortController()
    const client = createStodexClient({ baseUrl: input.url, headers: input.headers, fetch: input.fetch })
    let timer: ReturnType<typeof setTimeout> | undefined
    let dismiss: ReturnType<typeof setTimeout> | undefined
    let previous: boolean | undefined
    const refresh = async () => {
      const result = await client.webConnection
        .status({ signal: AbortSignal.any([abort.signal, AbortSignal.timeout(4000)]), throwOnError: true })
        .then(
          (response) => Number(response.data.clients) > 0,
          () => false,
        )
      if (abort.signal.aborted) return
      if (result !== previous && (previous !== undefined || result)) {
        clearTimeout(dismiss)
        setStatus(result ? "Web connected" : "Web disconnected")
        dismiss = setTimeout(() => setStatus(undefined), 5000)
      }
      previous = result
      timer = setTimeout(refresh, 3000)
    }
    setStatus(undefined)
    void refresh()
    return () => {
      abort.abort()
      clearTimeout(timer)
      clearTimeout(dismiss)
    }
  }, [input.url, input.headers, input.fetch, url])
  if (!url || !status) return children
  return (
    <Text dimColor wrap="truncate">
      {status} · <Link url={url}>{webUrlLabel(url)}</Link>
    </Text>
  )
}
