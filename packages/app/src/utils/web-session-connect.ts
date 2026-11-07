import type { StodexClient } from "@stodex-ai/sdk/v2/client"

export class WebSessionConnectionError extends Error {
  constructor(
    readonly retryable: boolean,
    options?: ErrorOptions,
  ) {
    super("Could not connect to this session. Retry the connection.", options)
  }
}

/** Retry only the idempotent ownership handshake, never a prompt or tool call. */
export async function connectWebSession(client: StodexClient, sessionID: string) {
  const signal = AbortSignal.timeout(70_000)
  for (let attempt = 0; ; attempt++) {
    try {
      const result = await client.webConnection.connect({ sessionID }, { signal, throwOnError: false })
      if (!result.response) throw result.error
      if (result.response.status !== 404 && !result.response.ok)
        throw new WebSessionConnectionError([408, 429, 500, 502, 503, 504].includes(result.response.status))
      return result
    } catch (error) {
      const failure =
        error instanceof WebSessionConnectionError
          ? error
          : new WebSessionConnectionError(error instanceof TypeError, { cause: error })
      if (!failure.retryable || signal.aborted || attempt >= 2) throw failure
      await new Promise((resolve) => setTimeout(resolve, 250 * (attempt + 1)))
    }
  }
}
