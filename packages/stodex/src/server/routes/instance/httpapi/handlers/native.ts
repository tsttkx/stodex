import { Effect, Option } from "effect"
import { HttpServerRequest } from "effect/unstable/http"
import { HttpApiBuilder } from "effect/unstable/httpapi"
import { CorsConfig } from "@stodex-ai/server/cors"
import { NativeDirectoryPicker } from "@/server/native-directory-picker"
import { RootHttpApi } from "../runtime-api"
import { NativePickerBusy, NativePickerForbidden, NativePickerUnavailable } from "../groups/native"

export const nativeHandlers = HttpApiBuilder.group(RootHttpApi, "native", (handlers) =>
  Effect.gen(function* () {
    const picker = yield* NativeDirectoryPicker.Service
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
        message: "System folder selection requires a browser on this computer.",
      })
    })
    return handlers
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
