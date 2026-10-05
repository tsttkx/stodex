import { Location } from "@opencode-ai/core/location"
import { LocationServiceMap } from "@opencode-ai/core/location-services"
import { AbsolutePath } from "@opencode-ai/core/schema"
import { WorkspaceV2 } from "@opencode-ai/core/workspace"
import { PtyID } from "@opencode-ai/core/pty/schema"
import { PtyTicket } from "@opencode-ai/core/pty/ticket"
import { hasPtyConnectTicketURL, PTY_CONNECT_TICKET_QUERY } from "@opencode-ai/protocol/groups/pty"
import path from "node:path"
import { Effect, Layer } from "effect"
import { HttpServerRequest, HttpServerResponse } from "effect/unstable/http"
import { HttpApiMiddleware } from "effect/unstable/httpapi"
import { CorsConfig, isAllowedRequestOrigin } from "./cors"

export type LocationServices = Layer.Success<ReturnType<(typeof LocationServiceMap.Service)["get"]>>

export class LocationMiddleware extends HttpApiMiddleware.Service<LocationMiddleware, { provides: LocationServices }>()(
  "@opencode/HttpApiLocation",
) {}

export function response<A, E, R>(data: Effect.Effect<A, E, R>) {
  return Effect.gen(function* () {
    const location = yield* Location.Service
    return {
      location: new Location.Info({
        directory: location.directory,
        workspaceID: location.workspaceID,
        project: location.project,
      }),
      data: yield* data,
    }
  })
}

function ref(request: HttpServerRequest.HttpServerRequest): Location.Ref {
  const query = new URL(request.url, "http://localhost").searchParams
  const workspaceID = query.get("location[workspace]") || request.headers["x-opencode-workspace"]
  const directory =
    query.get("location[directory]") ||
    (request.headers["x-opencode-directory"] ? decode(request.headers["x-opencode-directory"]) : process.cwd())
  return Location.Ref.make({
    directory: AbsolutePath.make(directory),
    workspaceID: workspaceID ? WorkspaceV2.ID.make(workspaceID) : undefined,
  })
}

function decode(input: string) {
  try {
    return decodeURIComponent(input)
  } catch {
    return input
  }
}

export const layer = Layer.effect(
  LocationMiddleware,
  Effect.gen(function* () {
    const locations = yield* LocationServiceMap.Service
    const tickets = yield* PtyTicket.Service
    const cors = yield* CorsConfig
    return LocationMiddleware.of((effect) =>
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest
        const location = ref(request)
        const url = new URL(request.url, "http://localhost")
        // Ticket authentication must precede directory services, which can load project plugins.
        // The connect handler still consumes the ticket atomically immediately before upgrading.
        if (hasPtyConnectTicketURL(url)) {
          const valid =
            isAllowedRequestOrigin(request.headers.origin, request.headers.host, cors) &&
            (yield* tickets.validate({
              ticket: url.searchParams.get(PTY_CONNECT_TICKET_QUERY)!,
              ptyID: PtyID.make(decode(url.pathname.split("/").at(-2)!)),
              directory: path.resolve(location.directory),
              workspaceID: location.workspaceID,
            }))
          if (!valid) return HttpServerResponse.empty({ status: 403 })
        }
        return yield* effect.pipe(Effect.provide(locations.get(location).pipe(Layer.orDie)))
      }),
    )
  }),
)
