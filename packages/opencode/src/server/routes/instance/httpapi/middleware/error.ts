import { NamedError } from "@opencode-ai/core/util/error"
import { ConfigErrorV1 } from "@opencode-ai/core/v1/config/error"
import { Cause, Effect, Option, Schema } from "effect"
import {
  HttpRouter,
  HttpServerError,
  HttpServerRequest,
  HttpServerRespondable,
  HttpServerResponse,
} from "effect/unstable/http"

// Keep typed HttpApi failures on their declared error path; this boundary only replaces defect-only empty 500s.
export const errorLayer = HttpRouter.middleware<{ handles: unknown }>()((effect) =>
  effect.pipe(
    Effect.catchCause((cause) =>
      Effect.gen(function* () {
        const defect = cause.reasons.filter(Cause.isDieReason).find((reason) => {
          if (HttpServerResponse.isHttpServerResponse(reason.defect)) return false
          if (HttpServerError.isHttpServerError(reason.defect)) return false
          if (HttpServerRespondable.isRespondable(reason.defect)) return false
          return true
        })
        if (!defect) return yield* Effect.failCause(cause)

        const error = defect.defect
        if (error instanceof SyntaxError) {
          const request = yield* HttpServerRequest.HttpServerRequest
          const contentType = request.headers["content-type"]?.split(";", 1)[0]?.trim() ?? ""
          if (/^application\/(?:[\w.+-]+\+)?json$/i.test(contentType)) {
            const body = yield* Effect.option(request.text)
            if (
              Option.isSome(body) &&
              Option.isNone(Schema.decodeUnknownOption(Schema.UnknownFromJsonString)(body.value))
            ) {
              yield* Effect.logWarning("invalid JSON request body")
              const data = { message: "Invalid JSON request body", kind: "Payload" }
              return HttpServerResponse.jsonUnsafe(
                request.url.startsWith("/api/")
                  ? { _tag: "InvalidRequestError", ...data }
                  : { name: "BadRequest", data },
                { status: 400 },
              )
            }
          }
        }
        if (
          ConfigErrorV1.JsonError.isInstance(error) ||
          ConfigErrorV1.InvalidError.isInstance(error) ||
          ConfigErrorV1.FrontmatterError.isInstance(error) ||
          ConfigErrorV1.DirectoryTypoError.isInstance(error)
        ) {
          return HttpServerResponse.jsonUnsafe(error.toObject(), { status: 400 })
        }

        const ref = `err_${crypto.randomUUID().slice(0, 8)}`

        yield* Effect.logError("failed", { ref, error, cause: Cause.pretty(cause) })
        return HttpServerResponse.jsonUnsafe(
          new NamedError.Unknown({
            message: "Unexpected server error. Check server logs for details.",
            ref,
          }).toObject(),
          { status: 500 },
        )
      }),
    ),
  ),
).layer
