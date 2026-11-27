import { Effect, Option, Queue, Schema } from "effect"
import { HttpServerRequest, HttpServerResponse } from "effect/unstable/http"
import { BrowserAction } from "@stodex-ai/schema/sidebar-browser"
import { Global } from "@stodex-ai/core/global"
import { HttpApiBuilder } from "effect/unstable/httpapi"
import { CorsConfig } from "@stodex-ai/server/cors"
import { NativeDirectoryPicker } from "@/server/native-directory-picker"
import { NativeFileActions } from "@/server/native-file-actions"
import { RootHttpApi } from "../runtime-api"
import {
  NativeFileInvalid,
  NativeFileNotFound,
  NativePickerBusy,
  NativePickerForbidden,
  NativePickerUnavailable,
} from "../groups/native"

export const nativeHandlers = HttpApiBuilder.group(RootHttpApi, "native", (handlers) =>
  Effect.gen(function* () {
    const picker = yield* NativeDirectoryPicker.Service
    const files = yield* NativeFileActions.Service
    const cors = yield* CorsConfig
    const local = Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest
      const referer = request.method === "GET" && request.headers.referer
      if (
        NativeDirectoryPicker.localPickerRequest(
          {
            remoteAddress: Option.getOrUndefined(request.remoteAddress),
            host: request.headers.host,
            origin: request.headers.origin ?? (referer && URL.canParse(referer) ? new URL(referer).origin : undefined),
            forwardedFor: request.headers["x-forwarded-for"],
          },
          cors,
        )
      )
        return
      return yield* new NativePickerForbidden({
        message: "System file actions require a browser on this computer.",
      })
    })
    return handlers
      .handleRaw("browser", ({ request }) =>
        Effect.gen(function* () {
          yield* local
          const origin = request.headers.origin
          if (!origin || !URL.canParse(origin) || new URL(origin).host !== request.headers.host)
            return HttpServerResponse.empty({ status: 403 })
          if (request.headers.upgrade?.toLowerCase() !== "websocket") return HttpServerResponse.empty({ status: 426 })
          const { openSidebarBrowser, sidebarBrowserEnabled } = yield* Effect.promise(() => import("@/server/sidebar-browser"))
          const profile = Global.make().data
          if (!(yield* Effect.promise(() => sidebarBrowserEnabled(profile)))) return HttpServerResponse.empty({ status: 403 })
          const socket = yield* request.upgrade.pipe(Effect.orDie)
          const write = yield* socket.writer
          const out = yield* Queue.unbounded<string | null>()
          let frame: Uint8Array | undefined
          const tab = yield* Effect.acquireRelease(
            Effect.tryPromise({
              try: () =>
                openSidebarBrowser((data) => {
                  if (!(data instanceof Uint8Array)) {
                    Queue.offerUnsafe(out, JSON.stringify(data))
                    return
                  }
                  // Coalesce paints without dropping navigation or clipboard events.
                  if (!frame) Queue.offerUnsafe(out, null)
                  frame = data
                }, profile),
              catch: (error) => new NativePickerUnavailable({ message: String(error) }),
            }),
            (tab) => Effect.promise(() => tab.close()),
          ).pipe(Effect.option)
          if (Option.isNone(tab)) {
            yield* socket
              .runRaw(() => Effect.void, {
                onOpen: write(JSON.stringify({ type: "error", text: "Chrome / Edge / Chromium is unavailable." })).pipe(
                  Effect.ignore,
                ),
              })
              .pipe(Effect.ignore)
            return HttpServerResponse.empty()
          }
          const decode = Schema.decodeUnknownOption(Schema.fromJsonString(BrowserAction))
          const inputs = yield* Queue.bounded<BrowserAction>(128)
          const receive = Effect.forever(
            Queue.take(inputs).pipe(
              Effect.flatMap((action) =>
                Effect.tryPromise(() => tab.value.input(action)).pipe(
                  Effect.catch((error) => {
                    Queue.offerUnsafe(out, JSON.stringify({ type: "error", text: error.message }))
                    return Effect.void
                  }),
                ),
              ),
            ),
          )
          const drain = Effect.forever(
            Queue.take(out).pipe(
              Effect.flatMap((data) => {
                if (data !== null) return write(data)
                const next = frame
                frame = undefined
                return next ? write(next) : Effect.void
              }),
            ),
          )
          yield* Effect.race(
            Effect.race(receive, drain),
            socket.runRaw((raw) => {
              if (raw.length > 100000) return Effect.void
              const action = decode(typeof raw === "string" ? raw : new TextDecoder().decode(raw))
              if (Option.isNone(action)) return Effect.void
              return Queue.offer(inputs, action.value)
            }),
          ).pipe(Effect.ignore)
          return HttpServerResponse.empty()
        }).pipe(Effect.scoped),
      )
      .handle("fileOpen", (ctx) =>
        local.pipe(
          Effect.andThen(files.open(ctx.payload)),
          Effect.as(true),
          Effect.catchTag("NativeFileActionError", (error) =>
            Effect.fail(
              error.reason === "invalid"
                ? new NativeFileInvalid({ message: error.message })
                : error.reason === "missing"
                  ? new NativeFileNotFound({ message: error.message })
                  : new NativePickerUnavailable({ message: error.message }),
            ),
          ),
        ),
      )
      .handle("directoryPickerAvailable", () => local.pipe(Effect.as({ available: picker.available })))
      .handle("directoryPickerOpen", (ctx) =>
        local.pipe(
          Effect.andThen(picker.pick(ctx.payload)),
          Effect.map((paths) => ({ paths })),
          Effect.catchTag("NativeDirectoryPickerError", (error) =>
            Effect.fail(
              error.reason === "busy"
                ? new NativePickerBusy({ message: error.message })
                : new NativePickerUnavailable({ message: error.message }),
            ),
          ),
        ),
      )
  }),
)
