import { AsyncLocalStorage } from "node:async_hooks"
import type { RequestAdmission } from "@stodex-ai/llm/route"

// The SDK resolves URLs and credentials after its language-model middleware.
// Carry only the current attempt's admission callback across that async boundary;
// cached SDK models must never retain a session's callback or credentials.
const current = new AsyncLocalStorage<(target: RequestAdmission.Target) => Promise<void>>()

export function run<T>(admit: (target: RequestAdmission.Target) => Promise<void>, fn: () => T): T {
  return current.run(admit, fn)
}

export async function beforeFetch(input: RequestInfo | URL, init?: RequestInit) {
  const admit = current.getStore()
  if (!admit) return
  const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined))
  await admit({
    url: input instanceof Request ? input.url : String(input),
    headers: Object.fromEntries(headers.entries()),
  })
}

export * as ProviderAdmission from "./request-admission"
