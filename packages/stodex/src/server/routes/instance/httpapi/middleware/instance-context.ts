import { InstanceRef, WorkspaceRef } from "@/effect/instance-ref"
import { InstanceStore } from "@/project/instance-store"
import { resolvePersonalLibrary } from "@/workbench/personal-library"
import { FSUtil } from "@stodex-ai/core/fs-util"
import { Global } from "@stodex-ai/core/global"
import { PtyID } from "@stodex-ai/core/pty/schema"
import { PtyTicket } from "@stodex-ai/core/pty/ticket"
import { CorsConfig, isAllowedRequestOrigin, type CorsOptions } from "@stodex-ai/server/cors"
import { hasPtyConnectTicketURL, PTY_CONNECT_TICKET_QUERY } from "@/server/shared/pty-ticket"
import { Context, Effect, Layer } from "effect"
import path from "node:path"
import { HttpServerRequest, HttpServerResponse } from "effect/unstable/http"
import { HttpApiMiddleware } from "effect/unstable/httpapi"
import { WorkspaceRouteContext } from "./workspace-routing"

export const PersonalLibraryPreview = Context.Reference<boolean>("@stodex/PersonalLibraryPreview", {
  defaultValue: () => false,
})

export class InstanceContextMiddleware extends HttpApiMiddleware.Service<
  InstanceContextMiddleware,
  {
    requires: WorkspaceRouteContext
  }
>()("@stodex/ExperimentalHttpApiInstanceContext") {}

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
  data: string,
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
    // The catalog starts at placement and rejoins after plugin config hooks.
    // These reads use configuration, persisted rows and the event bridge.
    // The session PATCH handler checks the decoded payload before any mutation.
    const read = request.method === "GET"
    const sessionPatch = !route.workspaceID && request.method === "PATCH" && /^\/session\/ses_[\w-]+$/.test(url.pathname)
    // Workbench storage/validation routes only need the resolved directory context,
    // not a full project bootstrap (LSP/VCS/Snapshot/Plugin) which can stall on home dirs.
    const workbenchPlacement = !route.workspaceID && (
      url.pathname === "/web/workbench" ||
      url.pathname === "/web/workbench/item" ||
      url.pathname === "/web/workbench/workflow" ||
      url.pathname === "/web/workbench/workflow/check" ||
      url.pathname === "/web/workbench/workflow/runs" ||
      url.pathname === "/web/workbench/library/initialize" ||
      url.pathname === "/web/workbench/library/history" ||
      url.pathname === "/web/workbench/library/item" ||
      url.pathname === "/web/workbench/library/files"
    )
    // A preview needs the resolved root and filesystem access. Waiting for project
    // plugins or VCS here leaves an already-open library item blank on cold start.
    const filePreview = read && !route.workspaceID &&
      ["/path", "/file", "/file/content"].includes(url.pathname) && path.basename(route.directory).toLowerCase() === "library" &&
      (yield* Effect.tryPromise(() => resolvePersonalLibrary(data)).pipe(
        Effect.map((directory) => path.relative(directory, route.directory) === ""),
        Effect.orElseSucceed(() => false),
      ))
    // These read-only plugin declarations do not require running plugin hooks.
    // Preserve the normal workspace lifecycle and every write's authorization.
    const pluginMetadata = read && !route.workspaceID && [
      "/plugin", "/plugin/details", "/plugin/resources/origins", "/plugin/markets",
      "/plugin/market", "/plugin/market/details", "/plugin/submission", "/plugin/builtin/browser",
    ].includes(url.pathname)
    // The shell needs the server's config directory to request the catalog.
    // Start the normal instance as before, but /path only reads its placement.
    const pathMetadata = read && !route.workspaceID && url.pathname === "/path"
    const ctx = yield* pluginMetadata
      ? store.placement({ directory: route.directory }, { bootstrap: false })
      : (read && url.pathname === "/config/providers") || pathMetadata || workbenchPlacement || filePreview
      ? store.placement({ directory: route.directory })
      : sessionPatch || (read && !route.workspaceID && (
        ["/agent", "/permission", "/question", "/session/status", "/event",
          "/experimental/coordinator/state", "/experimental/dynamic-workflow/state"].includes(url.pathname) ||
        /^\/config\/permission-source\/(?:userSettings|projectSettings|localSettings)$/.test(url.pathname) ||
        /^\/session\/ses_[\w-]+(?:\/(?:children|todo|message))?$/.test(url.pathname)
      )) ? store.configured({ directory: route.directory }) : store.load({ directory: route.directory })
    return yield* effect.pipe(
      Effect.provideService(InstanceRef, ctx),
      Effect.provideService(WorkspaceRef, route.workspaceID),
      Effect.provideService(PersonalLibraryPreview, filePreview),
    )
  })
}

export const instanceContextLayer = Layer.effect(
  InstanceContextMiddleware,
  Effect.gen(function* () {
    const store = yield* InstanceStore.Service
    const tickets = yield* PtyTicket.Service
    const cors = yield* CorsConfig
    const global = yield* Global.Service
    return InstanceContextMiddleware.of((effect) => provideInstanceContext(effect, store, tickets, cors, global.data))
  }),
)
