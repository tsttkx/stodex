import { Effect } from "effect"
import { HttpEffect, HttpServerResponse } from "effect/unstable/http"

export const noStoreCredentialResponse = HttpEffect.appendPreResponseHandler((_request, response) =>
  Effect.succeed(HttpServerResponse.setHeader(response, "cache-control", "no-store")),
)

const credentialFields = new Set([
  "apikey", "key", "token", "accesstoken", "refreshtoken", "clientsecret", "password",
  "authorization", "cookie", "headers", "credential", "credentials",
])

export function publicProviderSettings<Value>(settings: Readonly<Record<string, Value>>): Record<string, Value> {
  return Object.fromEntries(Object.entries(settings).filter(([key]) =>
    !credentialFields.has(key.replace(/[_\s-]/g, "").toLowerCase()),
  ))
}
