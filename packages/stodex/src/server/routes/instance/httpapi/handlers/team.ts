import { TeamStore } from "@stodex-ai/core/team-store"
import { Effect } from "effect"
import { HttpApiBuilder } from "effect/unstable/httpapi"
import { InstanceHttpApi } from "../runtime-api"

export const teamHandlers = HttpApiBuilder.group(InstanceHttpApi, "team", (handlers) =>
  Effect.gen(function* () {
    const teams = yield* TeamStore.Service
    const list = Effect.fn("TeamHttpApi.list")(function* () {
      return yield* teams.list()
    })
    return handlers.handle("list", list)
  }),
)
