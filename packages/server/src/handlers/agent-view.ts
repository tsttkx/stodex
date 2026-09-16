import { Effect } from "effect"
import { HttpApiBuilder } from "effect/unstable/httpapi"
import { AgentView } from "@opencode-ai/core/session/agent-view"
import { InvalidRequestError, ServiceUnavailableError } from "@opencode-ai/protocol/errors"
import { Api } from "../api"

export const AgentViewHandler = HttpApiBuilder.group(Api, "server.agentView", (handlers) =>
  Effect.gen(function* () {
    const agents = yield* AgentView.Service
    const invalid = (error: AgentView.Error) => new InvalidRequestError({ message: error.message })
    return handlers
      .handle("agentView.list", () =>
        agents.list().pipe(
          Effect.map((data) => ({ data })),
          Effect.mapError((error) => new ServiceUnavailableError({ service: "Agent View", message: error.message })),
        ),
      )
      .handle("agentView.dispatch", (ctx) =>
        agents.dispatch(ctx.payload).pipe(
          Effect.map((data) => ({ data })),
          Effect.mapError(invalid),
        ),
      )
      .handle("agentView.fork", (ctx) =>
        agents.fork({ ...ctx.payload, sessionID: ctx.params.sessionID }).pipe(
          Effect.map((data) => ({ data })),
          Effect.mapError(invalid),
        ),
      )
      .handle("agentView.background", (ctx) =>
        agents.background(ctx.params.sessionID).pipe(
          Effect.map((data) => ({ data })),
          Effect.mapError(invalid),
        ),
      )
      .handle("agentView.status", (ctx) =>
        agents.status(ctx.params.sessionID).pipe(
          Effect.map((data) => ({ data })),
          Effect.mapError(invalid),
        ),
      )
      .handle("agentView.peek", (ctx) =>
        agents.peek(ctx.params.sessionID).pipe(
          Effect.map((data) => ({ data })),
          Effect.mapError(invalid),
        ),
      )
      .handle("agentView.requests", (ctx) =>
        agents.requests(ctx.params.sessionID).pipe(
          Effect.map((data) => ({ data })),
          Effect.mapError(invalid),
        ),
      )
      .handle("agentView.answer", (ctx) =>
        agents.answer(ctx.params.sessionID, ctx.payload.answer).pipe(Effect.mapError(invalid)),
      )
      .handle("agentView.reply", (ctx) =>
        agents.reply({ ...ctx.payload, sessionID: ctx.params.sessionID }).pipe(Effect.mapError(invalid)),
      )
      .handle("agentView.stop", (ctx) => agents.stop(ctx.params.sessionID).pipe(Effect.mapError(invalid)))
      .handle("agentView.update", (ctx) =>
        agents.update({ ...ctx.payload, sessionID: ctx.params.sessionID }).pipe(Effect.mapError(invalid)),
      )
  }),
)
