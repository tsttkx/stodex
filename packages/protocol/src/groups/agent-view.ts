import { Schema } from "effect"
import { HttpApiEndpoint, HttpApiGroup, HttpApiSchema, OpenApi } from "effect/unstable/httpapi"
import { AgentView } from "@opencode-ai/schema/agent-view"
import { Session } from "@opencode-ai/schema/session"
import { SessionMessage } from "@opencode-ai/schema/session-message"
import { InvalidRequestError, ServiceUnavailableError } from "../errors"

export const AgentViewGroup = HttpApiGroup.make("server.agentView")
  .add(
    HttpApiEndpoint.get("agentView.list", "/api/agent-view", {
      success: Schema.Struct({ data: Schema.Array(AgentView.Info) }),
      error: ServiceUnavailableError,
    }).annotateMerge(
      OpenApi.annotations({ identifier: "v2.agentView.list", summary: "List local background sessions" }),
    ),
  )
  .add(
    HttpApiEndpoint.post("agentView.dispatch", "/api/agent-view", {
      payload: AgentView.Dispatch,
      success: Schema.Struct({ data: AgentView.Info }),
      error: [InvalidRequestError, ServiceUnavailableError],
    }).annotateMerge(
      OpenApi.annotations({ identifier: "v2.agentView.dispatch", summary: "Start an independent background session" }),
    ),
  )
  .add(
    HttpApiEndpoint.post("agentView.background", "/api/agent-view/:sessionID/background", {
      params: { sessionID: Session.ID },
      success: Schema.Struct({ data: AgentView.Info }),
      error: [InvalidRequestError, ServiceUnavailableError],
    }).annotateMerge(
      OpenApi.annotations({
        identifier: "v2.agentView.background",
        summary: "Keep the current session running in the background",
      }),
    ),
  )
  .add(
    HttpApiEndpoint.post("agentView.fork", "/api/agent-view/:sessionID/fork", {
      params: { sessionID: Session.ID },
      payload: AgentView.Fork,
      success: Schema.Struct({ data: AgentView.Info }),
      error: [InvalidRequestError, ServiceUnavailableError],
    }).annotateMerge(
      OpenApi.annotations({
        identifier: "v2.agentView.fork",
        summary: "Copy a conversation into an independent background session",
      }),
    ),
  )
  .add(
    HttpApiEndpoint.get("agentView.status", "/api/agent-view/:sessionID/status", {
      params: { sessionID: Session.ID },
      success: Schema.Struct({ data: AgentView.Info }),
      error: InvalidRequestError,
    }).annotateMerge(
      OpenApi.annotations({ identifier: "v2.agentView.status", summary: "Read the live status from the owning host" }),
    ),
  )
  .add(
    HttpApiEndpoint.get("agentView.peek", "/api/agent-view/:sessionID/peek", {
      params: { sessionID: Session.ID },
      success: Schema.Struct({ data: AgentView.Peek }),
      error: [InvalidRequestError, ServiceUnavailableError],
    }).annotateMerge(
      OpenApi.annotations({ identifier: "v2.agentView.peek", summary: "Peek at recent session output" }),
    ),
  )
  .add(
    HttpApiEndpoint.get("agentView.requests", "/api/agent-view/:sessionID/requests", {
      params: { sessionID: Session.ID },
      success: Schema.Struct({ data: AgentView.Requests }),
      error: InvalidRequestError,
    }).annotateMerge(
      OpenApi.annotations({
        identifier: "v2.agentView.requests",
        summary: "Read this session's pending questions and permissions",
      }),
    ),
  )
  .add(
    HttpApiEndpoint.post("agentView.answer", "/api/agent-view/:sessionID/answer", {
      params: { sessionID: Session.ID },
      payload: Schema.Struct({ answer: AgentView.Answer }),
      success: HttpApiSchema.NoContent,
      error: [InvalidRequestError, ServiceUnavailableError],
    }).annotateMerge(
      OpenApi.annotations({
        identifier: "v2.agentView.answer",
        summary: "Answer an explicit pending request in this session",
      }),
    ),
  )
  .add(
    HttpApiEndpoint.post("agentView.reply", "/api/agent-view/:sessionID/reply", {
      params: { sessionID: Session.ID },
      payload: Schema.Struct({ messageID: SessionMessage.ID, text: Schema.String }),
      success: HttpApiSchema.NoContent,
      error: [InvalidRequestError, ServiceUnavailableError],
    }).annotateMerge(
      OpenApi.annotations({ identifier: "v2.agentView.reply", summary: "Reply to a background session" }),
    ),
  )
  .add(
    HttpApiEndpoint.post("agentView.stop", "/api/agent-view/:sessionID/stop", {
      params: { sessionID: Session.ID },
      success: HttpApiSchema.NoContent,
      error: [InvalidRequestError, ServiceUnavailableError],
    }).annotateMerge(
      OpenApi.annotations({
        identifier: "v2.agentView.stop",
        summary: "Stop background work without removing its history",
      }),
    ),
  )
  .add(
    HttpApiEndpoint.patch("agentView.update", "/api/agent-view/:sessionID", {
      params: { sessionID: Session.ID },
      payload: Schema.Struct({
        title: Schema.String.pipe(Schema.optional),
        pinned: Schema.Boolean.pipe(Schema.optional),
        removed: Schema.Boolean.pipe(Schema.optional),
      }),
      success: HttpApiSchema.NoContent,
      error: InvalidRequestError,
    }).annotateMerge(
      OpenApi.annotations({ identifier: "v2.agentView.update", summary: "Rename, pin, or hide a background session" }),
    ),
  )
