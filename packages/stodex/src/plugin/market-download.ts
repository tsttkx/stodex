export class MarketHttpError extends Error {
  constructor(
    readonly status: number,
    host: string,
  ) {
    super("HTTP " + status + " · " + host)
  }
}

export async function download(url: string, limit: number) {
  const response = await fetch(url, {
    signal: AbortSignal.timeout(20_000),
    redirect: "error",
    headers: { "User-Agent": "Stodex-Marketplace" },
  })
  if (!response.ok || !response.body) throw new MarketHttpError(response.status, new URL(url).hostname)
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let length = 0
  try {
    while (true) {
      const read = await reader.read()
      if (read.done) break
      length += read.value.length
      if (length > limit) throw new Error("Marketplace download exceeds size limit")
      chunks.push(read.value)
    }
  } finally {
    await reader.cancel().catch(() => {})
  }
  return Buffer.concat(chunks, length)
}
