import { Schema } from "effect"
import { SessionID } from "@/session/schema"
import { HttpApi, HttpApiEndpoint, HttpApiGroup, OpenApi } from "effect/unstable/httpapi"
import { PromptInput } from "@stodex-ai/schema/prompt-input"
import { SessionInput } from "@stodex-ai/schema/session-input"
import { SessionMessage } from "@stodex-ai/schema/session-message"
import { Model } from "@stodex-ai/schema/model"

export const WebPrompt = Schema.Struct({
  id: SessionMessage.ID,
  prompt: PromptInput.Prompt,
  model: Model.Ref,
  agent: Schema.String,
  delivery: Schema.optional(SessionInput.Delivery),
})

export class WebConnectionError extends Schema.ErrorClass<WebConnectionError>("WebConnectionError")(
  { message: Schema.String },
  { httpApiStatus: 503 },
) {}

export const WebConnectionApi = HttpApi.make("webConnection").add(
  HttpApiGroup.make("webConnection").add(
    HttpApiEndpoint.get("status", "/web/connection", {
      success: Schema.Struct({ clients: Schema.Number }),
    }).annotateMerge(
      OpenApi.annotations({ identifier: "webConnection.status", summary: "Read browser connection presence" }),
    ),
    HttpApiEndpoint.post("connect", "/web/session/:sessionID/connect", {
      params: { sessionID: SessionID },
      success: Schema.Struct({
        connection: Schema.NullOr(Schema.Struct({ url: Schema.String, authorization: Schema.String })),
      }),
      error: WebConnectionError,
    }).annotateMerge(
      OpenApi.annotations({
        identifier: "webConnection.connect",
        summary: "Resolve the local session's authenticated Web transport",
      }),
    ),
    HttpApiEndpoint.post("submit", "/web/session/:sessionID/submit", {
      params: { sessionID: SessionID },
      payload: WebPrompt,
      success: Schema.Struct({ data: SessionInput.Admitted }),
      error: WebConnectionError,
    }).annotateMerge(
      OpenApi.annotations({
        identifier: "webConnection.submit",
        summary: "Save a Web prompt before starting its owning session host",
      }),
    ),
    HttpApiEndpoint.post("interrupt", "/web/session/:sessionID/interrupt", {
      params: { sessionID: SessionID },
      payload: Schema.Struct({ inputIDs: Schema.Array(SessionMessage.ID) }),
      success: Schema.Struct({ cancelled: Schema.Array(SessionMessage.ID) }),
      error: WebConnectionError,
    }).annotateMerge(
      OpenApi.annotations({
        identifier: "webConnection.interrupt",
        summary: "Cancel saved Web inputs and interrupt their current local owner",
      }),
    ),
  ),
)
