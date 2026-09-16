import { Schema } from "effect"
import { HttpApiEndpoint, HttpApiGroup, HttpApiSchema, OpenApi } from "effect/unstable/httpapi"
import { CrossSession } from "@opencode-ai/schema/cross-session"
import { Session } from "@opencode-ai/schema/session"
import { InvalidRequestError } from "../errors"

export const LocalMessageGroup = HttpApiGroup.make("server.localMessage")
  .add(
    HttpApiEndpoint.get("localMessage.roots", "/api/local-message/roots", {
      success: Schema.Struct({ data: Schema.Array(Session.ID) }),
    }).annotateMerge(
      OpenApi.annotations({
        identifier: "v2.localMessage.roots",
        summary: "List independent sessions currently open in this host",
      }),
    ),
  )
  .add(
    HttpApiEndpoint.post("localMessage.receive", "/api/local-message/receive", {
      payload: CrossSession.Receive,
      success: Schema.Struct({ data: CrossSession.Receipt }),
      error: InvalidRequestError,
    }).annotateMerge(
      OpenApi.annotations({
        identifier: "v2.localMessage.receive",
        summary: "Deliver a local peer message to its owning host",
      }),
    ),
  )
  .add(
    HttpApiEndpoint.post("localMessage.wake", "/api/local-message/wake", {
      payload: CrossSession.Wake,
      success: HttpApiSchema.NoContent,
      error: InvalidRequestError,
    }).annotateMerge(
      OpenApi.annotations({
        identifier: "v2.localMessage.wake",
        summary: "Wake an admitted local-message status on its owning host",
      }),
    ),
  )
