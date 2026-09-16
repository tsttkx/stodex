import { Effect } from "effect"
import { HttpApiBuilder } from "effect/unstable/httpapi"
import { CrossSession } from "@opencode-ai/core/session/cross-session"
import { InvalidRequestError } from "@opencode-ai/protocol/errors"
import { Api } from "../api"

export const LocalMessageHandler = HttpApiBuilder.group(Api, "server.localMessage", (handlers) =>
  Effect.gen(function* () {
    const messages = yield* CrossSession.Service
    const invalid = (error: CrossSession.Error) => new InvalidRequestError({ message: error.message })
    return handlers
      .handle("localMessage.roots", () => messages.localRoots().pipe(Effect.map((data) => ({ data }))))
      .handle("localMessage.receive", (ctx) =>
        messages.receive(ctx.payload).pipe(
          Effect.map((data) => ({ data })),
          Effect.mapError(invalid),
        ),
      )
      .handle("localMessage.wake", (ctx) => messages.wake(ctx.payload).pipe(Effect.mapError(invalid)))
  }),
)
