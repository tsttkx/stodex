import { Effect, Layer, Schema } from "effect"
import { makeGlobalNode } from "@stodex-ai/core/effect/app-node"
import { CrossSession } from "@stodex-ai/core/session/cross-session"
import { SessionSchema } from "@stodex-ai/core/session/schema"
import { SessionHost } from "./session-host"
import { SessionStore } from "@stodex-ai/core/session/store"
import { WebSessionHost } from "@stodex-ai/core/session/web-host"

export function transport(options: SessionHost.Options = {}, store?: SessionStore.Interface): CrossSession.TransportInterface {
  const hosts = SessionHost.manager(options)
  const error = (cause: unknown) =>
    new CrossSession.Error({ message: cause instanceof Error ? cause.message : String(cause) })
  const request = (sessionID: SessionSchema.ID, route: string, body: unknown) =>
    Effect.gen(function* () {
      const session = yield* (store?.get(sessionID) ?? Effect.succeed(undefined))
      const owner = session ? WebSessionHost.owner(session) : sessionID
      const host = (yield* hosts.list().pipe(Effect.mapError(error))).find((host) => host.sessionID === owner)
      if (!host) return yield* new CrossSession.Error({ message: "The target local session host is unavailable" })
      return yield* Effect.tryPromise({
        try: async () => {
          const response = await fetch(host.url + route, {
            method: "POST",
            headers: { ...host.headers, "Content-Type": "application/json" },
            body: JSON.stringify(body),
            redirect: "error",
            signal: AbortSignal.timeout(30_000),
          })
          if (!response.ok)
            throw new Error(
              `The target local session rejected the request (${response.status}): ${await response.text()}`,
            )
          return response
        },
        catch: error,
      })
    })
  return {
    list: () =>
      hosts.list().pipe(
        Effect.mapError(error),
        Effect.flatMap((hosts) =>
          Effect.forEach(
            hosts,
            (host) =>
              Effect.tryPromise({
                try: async () => {
                  const response = await fetch(`${host.url}/api/local-message/roots`, {
                    headers: host.headers,
                    redirect: "error",
                    signal: AbortSignal.timeout(1500),
                  })
                  if (!response.ok) return []
                  const body = await response.json()
                  const roots = Schema.decodeUnknownOption(Schema.Struct({ data: Schema.Array(SessionSchema.ID) }))(
                    body,
                  ).valueOrUndefined
                  return roots?.data ?? []
                },
                catch: error,
              }).pipe(Effect.catch(() => Effect.succeed([]))),
            { concurrency: "unbounded" },
          ),
        ),
        Effect.map((roots) => roots.flat()),
      ),
    send: (input) =>
      request(input.targetSessionID, "/api/local-message/receive", input).pipe(
        Effect.flatMap((response) =>
          Effect.tryPromise({
            try: async () => {
              const body = await response.json()
              return Schema.decodeUnknownSync(
                Schema.Struct({
                  data: Schema.Struct({
                    inputID: Schema.String,
                    target: Schema.String,
                    status: Schema.Literals(["delivered", "held", "refused"]),
                    message: Schema.String,
                  }),
                }),
              )(body).data
            },
            catch: error,
          }),
        ),
      ),
    wake: (input) => request(input.sessionID, "/api/local-message/wake", input).pipe(Effect.asVoid),
    attachment: (sessionID) => (store?.get(sessionID) ?? Effect.succeed(undefined)).pipe(
      Effect.flatMap((session) => Effect.tryPromise({
        try: () => SessionHost.attachment(SessionSchema.ID.make(session ? WebSessionHost.owner(session) : sessionID), options),
        catch: error,
      })),
    ),
  }
}

export const transportNode = makeGlobalNode({
  service: CrossSession.Transport,
  layer: Layer.effect(CrossSession.Transport, Effect.gen(function* () {
    const store = yield* SessionStore.Service
    return transport({}, store)
  })),
  deps: [SessionStore.node],
})

export * as SessionHostTransport from "./session-host-transport"
