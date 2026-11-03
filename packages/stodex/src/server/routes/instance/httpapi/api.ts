import { Schema } from "effect"
import { HttpApi } from "effect/unstable/httpapi"
import { EventV2 } from "@stodex-ai/core/event"
import { EventManifest } from "@/event-manifest"
import { Credential } from "@stodex-ai/core/credential"
import { Integration } from "@stodex-ai/core/integration"
import { SkillV2 } from "@stodex-ai/core/skill"
import { InstanceDisposed } from "@/server/event"
import { Question } from "@/question"
import { EventApi } from "./groups/event"
import { PtyConnectApi } from "./groups/pty"
import { makeApi } from "@stodex-ai/protocol/api"
import { LocationMiddleware } from "@stodex-ai/server/location"
import { SessionLocationMiddleware } from "@stodex-ai/server/middleware/session-location"
import { InstanceHttpApi, RootHttpApi } from "./runtime-api"

export { InstanceHttpApi, RootHttpApi } from "./runtime-api"

const EventSchema = Schema.Union([
  ...EventManifest.Latest.values()
    .map((definition) =>
      Schema.Struct({
        id: EventV2.ID,
        type: Schema.Literal(definition.type),
        properties: definition.data,
      }).annotate({ identifier: `Event.${definition.type}` }),
    )
    .toArray(),
  InstanceDisposed,
]).annotate({ identifier: "Event" })

export const ServerApi = makeApi({
  definitions: EventManifest.Latest.values().toArray(),
  locationMiddleware: LocationMiddleware,
  sessionLocationMiddleware: SessionLocationMiddleware,
})

export const StodexHttpApi = HttpApi.make("stodex")
  .addHttpApi(RootHttpApi)
  .addHttpApi(EventApi)
  .addHttpApi(InstanceHttpApi)
  .addHttpApi(ServerApi)
  .addHttpApi(PtyConnectApi)
  .annotate(HttpApi.AdditionalSchemas, [
    EventSchema,
    Question.Replied,
    Question.Rejected,
    Credential.Value,
    Integration.Inputs,
    Integration.Method,
    Integration.Ref,
    SkillV2.Source,
  ])

export type RootHttpApiType = typeof RootHttpApi
export type InstanceHttpApiType = typeof InstanceHttpApi
