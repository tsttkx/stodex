import { Effect, Option, Schema } from "effect"
import { HttpServerRequest } from "effect/unstable/http"
import { HttpApiBuilder } from "effect/unstable/httpapi"
import { SessionV2 } from "@stodex-ai/core/session"
import { SessionHost } from "@/cli/session-host"
import { NativeDirectoryPicker } from "@/server/native-directory-picker"
import { WebConnection } from "@/server/web-connection"
import { CorsConfig } from "@stodex-ai/server/cors"
import { RootHttpApi } from "../runtime-api"
import { WebConnectionError } from "../groups/web-connection"
import { makeWebSessionSubmit } from "@/server/web-session-submit"
import { SessionMessage } from "@stodex-ai/schema/session-message"
import { WebSessionHost } from "@stodex-ai/core/session/web-host"

export const webConnectionHandlers = HttpApiBuilder.group(RootHttpApi, "webConnection", (handlers) =>
  Effect.gen(function* () {
    const sessions = yield* SessionV2.Service
    const cors = yield* CorsConfig
    const hosts = SessionHost.manager()
    const submit = yield* makeWebSessionSubmit(hosts)
    return handlers
      .handle("status", () => Effect.succeed({ clients: WebConnection.count() }))
      .handle("interrupt", (ctx) =>
        Effect.gen(function* () {
          const request = yield* HttpServerRequest.HttpServerRequest
          if (
            !NativeDirectoryPicker.localPickerRequest(
              {
                remoteAddress: Option.getOrUndefined(request.remoteAddress),
                host: request.headers.host,
                origin: request.headers.origin,
                forwardedFor: request.headers["x-forwarded-for"],
              },
              cors,
            )
          )
            return yield* new WebConnectionError({ message: "Local interruption requires a browser on this computer." })
          const sessionID = SessionV2.ID.make(ctx.params.sessionID)
          // Cancel durable pending inputs before looking up the host: a host still
          // starting will then observe cancellation instead of running the prompt.
          const cancelled = yield* sessions.interrupt(sessionID, ctx.payload.inputIDs)
          const session = yield* sessions.get(sessionID)
          const owner = WebSessionHost.owner(session)
          if (!process.env.STODEX_HOST_SESSION_ID || process.env.STODEX_HOST_SESSION_ID === owner)
            return { cancelled }
          const host = yield* Effect.tryPromise(() => SessionHost.find(SessionV2.ID.make(owner)))
          if (!host) return { cancelled }
          const remote = yield* Effect.tryPromise(async () => {
            const url = new URL(`/api/session/${sessionID}/interrupt`, host.url)
            ctx.payload.inputIDs.forEach((id) => url.searchParams.append("inputIDs", id))
            const response = await fetch(url, {
              method: "POST",
              headers: host.headers,
              redirect: "error",
              signal: AbortSignal.timeout(5000),
            })
            if (!response.ok) throw new Error(`Session interruption failed (${response.status})`)
            return await response.json()
          }).pipe(
            Effect.flatMap(Schema.decodeUnknownEffect(Schema.Struct({ cancelled: Schema.Array(SessionMessage.ID) }))),
          )
          return {
            cancelled: [...new Set([...cancelled, ...remote.cancelled])].map((id) => SessionMessage.ID.make(id)),
          }
        }).pipe(Effect.catch((error) => new WebConnectionError({ message: error.message }))),
      )
      .handle("submit", (ctx) =>
        Effect.gen(function* () {
          const request = yield* HttpServerRequest.HttpServerRequest
          if (
            !NativeDirectoryPicker.localPickerRequest(
              {
                remoteAddress: Option.getOrUndefined(request.remoteAddress),
                host: request.headers.host,
                origin: request.headers.origin,
                forwardedFor: request.headers["x-forwarded-for"],
              },
              cors,
            )
          )
            return yield* new WebConnectionError({
              message: "Local prompt handoff requires a browser on this computer.",
            })
          return { data: yield* submit({ ...ctx.payload, sessionID: SessionV2.ID.make(ctx.params.sessionID) }) }
        }).pipe(Effect.catch((error) => new WebConnectionError({ message: error.message }))),
      )
      .handle("connect", (ctx) =>
        Effect.gen(function* () {
          // Ordinary servers already own their sessions; only per-session CLI hosts need a handoff.
          const owner = process.env.STODEX_HOST_SESSION_ID
          if (!owner) return { connection: null }
          const request = yield* HttpServerRequest.HttpServerRequest
          if (
            !NativeDirectoryPicker.localPickerRequest(
              {
                remoteAddress: Option.getOrUndefined(request.remoteAddress),
                host: request.headers.host,
                origin: request.headers.origin,
                forwardedFor: request.headers["x-forwarded-for"],
              },
              cors,
            )
          )
            return yield* new WebConnectionError({
              message: "Local session handoff requires a browser on this computer.",
            })
          const root = yield* sessions.get(SessionV2.ID.make(ctx.params.sessionID))
          const ancestry = [root]
          const seen = new Set<string>()
          while (ancestry.at(-1)?.parentID) {
            const current = ancestry.at(-1)!
            if (seen.has(current.id)) return yield* new WebConnectionError({ message: "Invalid session ancestry" })
            seen.add(current.id)
            ancestry.push(yield* sessions.get(current.parentID!))
          }
          const target = ancestry.at(-1)!
          const binding = WebSessionHost.owner(target)
          if (binding === owner) {
            if (binding !== target.id) yield* Effect.promise(() => SessionHost.share(SessionV2.ID.make(owner)))
            return { connection: null }
          }
          const placement = binding === target.id ? target : yield* sessions.get(SessionV2.ID.make(binding))
          const connection = yield* hosts.ensure({ sessionID: placement.id, directory: placement.location.directory })
          if (binding !== target.id) yield* Effect.promise(() => SessionHost.share(placement.id))
          return { connection: { url: connection.url, authorization: connection.headers.Authorization! } }
        }).pipe(Effect.catch((error) => Effect.fail(new WebConnectionError({ message: error.message })))),
      )
  }),
)
