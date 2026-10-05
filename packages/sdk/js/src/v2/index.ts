export * from "./client.js"
export * from "./server.js"

import { createStodexClient } from "./client.js"
import { createStodexServer } from "./server.js"
import type { ServerOptions } from "./server.js"

export * as data from "./data.js"

export async function createStodex(options?: ServerOptions) {
  const server = await createStodexServer({
    ...options,
  })

  const client = createStodexClient({
    baseUrl: server.url,
  })

  return {
    client,
    server,
  }
}
