import { InstanceRef, WorkspaceRef } from "@/effect/instance-ref"
import { InstanceStore } from "@/project/instance-store"
import { FSUtil } from "@opencode-ai/core/fs-util"
import { PtyID } from "@opencode-ai/core/pty/schema"
import { PtyTicket } from "@opencode-ai/core/pty/ticket"
import { CorsConfig, isAllowedRequestOrigin, type CorsOptions } from "@opencode-ai/server/cors"
import { hasPtyConnectTicketURL, PTY_CONNECT_TICKET_QUERY } from "@/server/shared/pty-ticket"
import { Effect, Layer } from "effect"
import { HttpServerRequest, HttpServerResponse } from "effect/unstable/http"
import { HttpApiMiddleware } from "effect/unstable/httpapi"
import { WorkspaceRouteContext } from "./workspace-routing"

export class InstanceContextMiddleware extends HttpApiMiddleware.Service<
  InstanceContextMiddleware,
  {
    requires: WorkspaceRouteContext
  }
>()("@opencode/ExperimentalHttpApiInstanceContext") {}

function decode(input: string): string {
  try {
    return decodeURIComponent(input)
  } catch {
    return input
  }
}

function provideInstanceContext<E>(
  effect: Effect.Effect<HttpServerResponse.HttpServerResponse, E>,
  store: InstanceStore.Interface,
  tickets: PtyTicket.Interface,
  cors: CorsOptions | undefined,
): Effect.Effect<
  HttpServerResponse.HttpServerResponse,
  E,
  WorkspaceRouteContext | HttpServerRequest.HttpServerRequest
> {
  return Effect.gen(function* () {
    const route = yield* WorkspaceRouteContext
    const request = yield* HttpServerRequest.HttpServerRequest
    const url = new URL(request.url, "http://localhost")
    // Remote workspace requests are validated by their destination. Local project bootstrap
    // must not run until this server has authenticated the ticket's complete scope.
    if (hasPtyConnectTicketURL(url)) {
      const valid =
        isAllowedRequestOrigin(request.headers.origin, request.headers.host, cors) &&
        (yield* tickets.validate({
          ticket: url.searchParams.get(PTY_CONNECT_TICKET_QUERY)!,
          ptyID: PtyID.make(decode(url.pathname.split("/").at(-2)!)),
          directory: FSUtil.resolve(route.directory),
          workspaceID: route.workspaceID,
        }))
      if (!valid) return HttpServerResponse.empty({ status: 403 })
    }
    const ctx = yield* store.load({ directory: route.directory })
    return yield* effect.pipe(
      Effect.provideService(InstanceRef, ctx),
      Effect.provideService(WorkspaceRef, route.workspaceID),
    )
  })
}

export const instanceContextLayer = Layer.effect(
  InstanceContextMiddleware,
  Effect.gen(function* () {
    const store = yield* InstanceStore.Service
    const tickets = yield* PtyTicket.Service
    const cors = yield* CorsConfig
    return InstanceContextMiddleware.of((effect) => provideInstanceContext(effect, store, tickets, cors))
  }),
)
