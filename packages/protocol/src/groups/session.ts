import { SessionMessage } from "@stodex-ai/schema/session-message"
import { SessionInput } from "@stodex-ai/schema/session-input"
import { PromptInput } from "@stodex-ai/schema/prompt-input"
import { Session } from "@stodex-ai/schema/session"
import { SessionContext } from "@stodex-ai/schema/session-context"
import { Project } from "@stodex-ai/schema/project"
import { AbsolutePath, NonNegativeInt, PositiveInt, RelativePath, optional, statics } from "@stodex-ai/schema/schema"
import { Workspace } from "@stodex-ai/schema/workspace"
import { Context, Effect, Encoding, Result, Schema, Struct } from "effect"
import { HttpApiEndpoint, HttpApiGroup, HttpApiMiddleware, HttpApiSchema, OpenApi } from "effect/unstable/httpapi"
import {
  ConflictError,
  InvalidCursorError,
  InvalidRequestError,
  MessageNotFoundError,
  ServiceUnavailableError,
  SessionNotFoundError,
  UnknownError,
} from "../errors"
import { Agent } from "@stodex-ai/schema/agent"
import { Model } from "@stodex-ai/schema/model"
import { Location } from "@stodex-ai/schema/location"
import { Revert } from "@stodex-ai/schema/revert"
import { SessionEvent } from "@stodex-ai/schema/session-event"
import { TaskList } from "@stodex-ai/schema/task-list"
import { SessionWorktree } from "@stodex-ai/schema/session-worktree"
import { SessionAgentTask } from "@stodex-ai/schema/session-agent-task"

const SessionsQueryFields = {
  workspace: Workspace.ID.pipe(Schema.optional),
  limit: Schema.NumberFromString.pipe(Schema.decodeTo(PositiveInt), Schema.optional).annotate({
    description: "Maximum number of sessions to return. Defaults to the newest 50 sessions.",
  }),
  order: Schema.optional(Schema.Union([Schema.Literal("asc"), Schema.Literal("desc")])).annotate({
    description: "Session order for the first page. Use desc for newest first or asc for oldest first.",
  }),
  search: Schema.optional(Schema.String),
}

const SessionsDirectoryQuery = Schema.Struct({
  ...SessionsQueryFields,
  directory: AbsolutePath,
})

const SessionsProjectQuery = Schema.Struct({
  ...SessionsQueryFields,
  project: Project.ID,
  subpath: RelativePath.pipe(Schema.optional),
})

const SessionsAllQuery = Schema.Struct(SessionsQueryFields)

const withCursor = <Fields extends Schema.Struct.Fields>(schema: Schema.Struct<Fields>) =>
  schema.mapFields((fields) => ({
    ...Struct.omit(fields, ["limit"]),
    anchor: Session.ListAnchor,
  }))

const SessionsCursorInput = Schema.Union([
  withCursor(SessionsDirectoryQuery),
  withCursor(SessionsProjectQuery),
  withCursor(SessionsAllQuery),
])
const SessionsCursorJson = Schema.fromJsonString(SessionsCursorInput)
const encodeSessionsCursor = Schema.encodeSync(SessionsCursorJson)
const decodeSessionsCursor = Schema.decodeUnknownEffect(SessionsCursorJson)
const invalidCursor = "Invalid cursor" as const

export const SessionsCursor = Schema.String.pipe(
  Schema.brand("SessionsCursor"),
  statics((schema) => {
    const make = schema.make.bind(schema)
    return {
      make: (input: typeof SessionsCursorInput.Type) => make(Encoding.encodeBase64Url(encodeSessionsCursor(input))),
      parse: (input: string) =>
        Effect.suspend(() => {
          const result = Encoding.decodeBase64UrlString(input)
          return Result.isFailure(result)
            ? Effect.fail(invalidCursor)
            : decodeSessionsCursor(result.success).pipe(Effect.mapError(() => invalidCursor))
        }),
    }
  }),
)
export type SessionsCursor = typeof SessionsCursor.Type

const SessionActive = Schema.Struct({
  type: Schema.Literal("running"),
}).annotate({ identifier: "SessionActive" })

const SessionHistoryLimit = PositiveInt.check(Schema.isLessThanOrEqualTo(100))

export const BackgroundShell = Schema.Struct({
  id: Schema.String,
  sessionID: Session.ID,
  command: Schema.String,
  description: Schema.String,
  kind: Schema.Literals(["bash", "monitor"]),
  status: Schema.Literals(["running", "completed", "failed", "killed"]),
  startTime: NonNegativeInt,
  endTime: Schema.optionalKey(NonNegativeInt),
  exitCode: Schema.optionalKey(Schema.Int),
}).annotate({ identifier: "BackgroundShell" })

export const SessionHistoryQuery = Schema.Struct({
  limit: Schema.NumberFromString.pipe(Schema.decodeTo(SessionHistoryLimit), Schema.optional),
  after: Schema.NumberFromString.pipe(Schema.decodeTo(NonNegativeInt), Schema.optional),
  inputIDs: Schema.Array(SessionMessage.ID).check(Schema.isMaxLength(32)).pipe(optional).annotate({
    description: "Only return admission, promotion and cancellation events for these input IDs in this session.",
  }),
})

const SessionsQueryCursor = SessionsCursor.annotate({
  description: "Opaque pagination cursor returned as cursor.previous or cursor.next in the previous response.",
})

export const SessionsQuery = Schema.Struct({
  ...SessionsQueryFields,
  directory: AbsolutePath.pipe(Schema.optional),
  project: Project.ID.pipe(Schema.optional),
  subpath: RelativePath.pipe(Schema.optional),
  cursor: SessionsQueryCursor.pipe(Schema.optional),
}).annotate({ identifier: "SessionsQuery" })

export const makeSessionGroup = <I extends HttpApiMiddleware.AnyId, S>(sessionLocationMiddleware: Context.Key<I, S>) =>
  HttpApiGroup.make("server.session")
    .add(
      HttpApiEndpoint.get("session.list", "/api/session", {
        query: SessionsQuery,
        success: Schema.Struct({
          data: Schema.Array(Session.Info),
          cursor: Schema.Struct({
            previous: SessionsCursor.pipe(Schema.optional),
            next: SessionsCursor.pipe(Schema.optional),
          }),
        }).annotate({ identifier: "SessionsResponse" }),
        error: [InvalidCursorError, InvalidRequestError],
      }).annotateMerge(
        OpenApi.annotations({
          identifier: "v2.session.list",
          summary: "List sessions",
          description:
            "Retrieve sessions in the requested order. Items keep that order across pages; use cursor.next or cursor.previous to move through the ordered list.",
        }),
      ),
    )
    .add(
      HttpApiEndpoint.post("session.create", "/api/session", {
        payload: Schema.Struct({
          id: Session.ID.pipe(Schema.optional),
          agent: Agent.ID.pipe(Schema.optional),
          model: Model.Ref.pipe(Schema.optional),
          location: Location.Ref.pipe(Schema.optional),
        }),
        success: Schema.Struct({ data: Session.Info }),
      }).annotateMerge(
        OpenApi.annotations({
          identifier: "v2.session.create",
          summary: "Create session",
          description: "Create a session at the requested location.",
        }),
      ),
    )
    .add(
      HttpApiEndpoint.get("session.active", "/api/session/active", {
        success: Schema.Struct({ data: Schema.Record(Session.ID, SessionActive) }),
      }).annotateMerge(
        OpenApi.annotations({
          identifier: "v2.session.active",
          summary: "List active sessions",
          description:
            "Retrieve foreground Session drains currently owned by this Stodex process. Sessions absent from the result are inactive.",
        }),
      ),
    )
    .add(
      HttpApiEndpoint.get("session.get", "/api/session/:sessionID", {
        params: { sessionID: Session.ID },
        success: Schema.Struct({ data: Session.Info }),
        error: SessionNotFoundError,
      }).annotateMerge(
        OpenApi.annotations({
          identifier: "v2.session.get",
          summary: "Get session",
          description: "Retrieve a session by ID.",
        }),
      ),
    )
    .add(
      HttpApiEndpoint.get("session.agentTasks", "/api/session/:sessionID/agent-tasks", {
        params: { sessionID: Session.ID },
        success: Schema.Struct({ data: Schema.Array(SessionAgentTask.Member) }),
        error: SessionNotFoundError,
      })
        .middleware(sessionLocationMiddleware)
        .annotateMerge(
          OpenApi.annotations({
            identifier: "v2.session.agentTasks",
            summary: "List ordinary session agent tasks",
            description:
              "Read the latest durable Task per child in this session's ordinary descendant tree, excluding Workflow and unrelated fork sessions. Does not resume or control execution.",
          }),
        ),
    )
    .add(
      HttpApiEndpoint.get("session.compactionStatus", "/api/session/:sessionID/compaction-status", {
        params: { sessionID: Session.ID },
        success: Schema.Struct({ data: Schema.NullOr(SessionEvent.Compaction.Status) }),
        error: SessionNotFoundError,
      }).middleware(sessionLocationMiddleware).annotateMerge(OpenApi.annotations({
        identifier: "v2.session.compactionStatus", summary: "Read the current or unconfirmed compaction attempt",
      })),
    )
    .add(
      HttpApiEndpoint.post("session.switchAgent", "/api/session/:sessionID/agent", {
        params: { sessionID: Session.ID },
        payload: Schema.Struct({ agent: Agent.ID }),
        success: HttpApiSchema.NoContent,
        error: SessionNotFoundError,
      })
        .annotateMerge(
          OpenApi.annotations({
            identifier: "v2.session.switchAgent",
            summary: "Switch session agent",
            description: "Switch the agent used by subsequent provider turns.",
          }),
        ),
    )
    .add(
      HttpApiEndpoint.post("session.switchModel", "/api/session/:sessionID/model", {
        params: { sessionID: Session.ID },
        payload: Schema.Struct({ model: Model.Ref }),
        success: HttpApiSchema.NoContent,
        error: SessionNotFoundError,
      })
        .annotateMerge(
          OpenApi.annotations({
            identifier: "v2.session.switchModel",
            summary: "Switch session model",
            description: "Switch the model used by subsequent provider turns.",
          }),
        ),
    )
    .add(
      HttpApiEndpoint.post("session.prompt", "/api/session/:sessionID/prompt", {
        params: { sessionID: Session.ID },
        payload: Schema.Struct({
          id: SessionMessage.ID.pipe(Schema.optional),
          prompt: PromptInput.Prompt,
          delivery: SessionInput.Delivery.pipe(Schema.optional),
          resume: Schema.Boolean.pipe(Schema.optional),
        }),
        success: Schema.Struct({ data: SessionInput.Admitted }),
        error: [ConflictError, SessionNotFoundError],
      })
        .annotateMerge(
          OpenApi.annotations({
            identifier: "v2.session.prompt",
            summary: "Send message",
            description: "Durably admit one session input and schedule agent-loop execution unless resume is false.",
          }),
        ),
    )
    .add(
      HttpApiEndpoint.post("session.activateInput", "/api/session/:sessionID/input/:inputID/activate", {
        params: { sessionID: Session.ID, inputID: SessionMessage.ID },
        success: HttpApiSchema.NoContent,
        error: [SessionNotFoundError, ConflictError, ServiceUnavailableError],
      }).annotateMerge(OpenApi.annotations({
        identifier: "v2.session.activateInput",
        summary: "Activate a saved prompt",
        description: "Open the owning runtime and wake this pending input. Completed, cancelled and held inputs never resume execution.",
      })),
    )
    .add(
      HttpApiEndpoint.post("session.compact", "/api/session/:sessionID/compact", {
        params: { sessionID: Session.ID },
        query: { requestID: Schema.String.pipe(optional), customInstructions: Schema.String.pipe(optional) },
        success: HttpApiSchema.NoContent,
        error: [SessionNotFoundError, ServiceUnavailableError],
      })
        .middleware(sessionLocationMiddleware)
        .annotateMerge(
          OpenApi.annotations({
            identifier: "v2.session.compact",
            summary: "Compact session",
            description: "Compact a session conversation.",
          }),
        ),
    )
    .add(
      HttpApiEndpoint.post("session.resume", "/api/session/:sessionID/resume", {
        params: { sessionID: Session.ID },
        success: HttpApiSchema.NoContent,
        error: [SessionNotFoundError, ServiceUnavailableError],
      })
        .middleware(sessionLocationMiddleware)
        .annotateMerge(
          OpenApi.annotations({
            identifier: "v2.session.resume",
            summary: "Resume session",
            description: "Explicitly run or join the session agent loop and return its execution result.",
          }),
        ),
    )
    .add(
      HttpApiEndpoint.post("session.enterWorktree", "/api/session/:sessionID/worktree/enter", {
        params: { sessionID: Session.ID },
        payload: SessionWorktree.Enter,
        success: Schema.Struct({ data: SessionWorktree.Result }),
        error: [SessionNotFoundError, InvalidRequestError],
      })
        .middleware(sessionLocationMiddleware)
        .annotateMerge(
          OpenApi.annotations({ identifier: "v2.session.enterWorktree", summary: "Enter a session worktree" }),
        ),
    )
    .add(
      HttpApiEndpoint.post("session.exitWorktree", "/api/session/:sessionID/worktree/exit", {
        params: { sessionID: Session.ID },
        payload: SessionWorktree.Exit,
        success: Schema.Struct({ data: SessionWorktree.Result }),
        error: [SessionNotFoundError, InvalidRequestError],
      })
        .middleware(sessionLocationMiddleware)
        .annotateMerge(
          OpenApi.annotations({ identifier: "v2.session.exitWorktree", summary: "Exit a session worktree" }),
        ),
    )
    .add(
      HttpApiEndpoint.post("session.openRuntime", "/api/session/:sessionID/runtime/open", {
        params: { sessionID: Session.ID },
        success: Schema.Struct({ data: Schema.Boolean }),
        error: [SessionNotFoundError, ServiceUnavailableError],
      })
        .annotateMerge(
          OpenApi.annotations({
            identifier: "v2.session.openRuntime",
            summary: "Open interactive session runtime",
            description: "Attach interactive runtime and initialize the enabled Team without executing saved input.",
          }),
        ),
    )
    .add(
      HttpApiEndpoint.post("session.closeRuntime", "/api/session/:sessionID/runtime/close", {
        params: { sessionID: Session.ID },
        query: { force: Schema.Literal("true").pipe(optional), ifIdle: Schema.Literal("true").pipe(optional) },
        success: Schema.Struct({ data: Schema.Boolean }),
        error: [SessionNotFoundError, ServiceUnavailableError],
      })
        .middleware(sessionLocationMiddleware)
        .annotateMerge(
          OpenApi.annotations({
            identifier: "v2.session.closeRuntime",
            summary: "Close interactive session runtime",
            description:
              "Stop this lead's Team members and clear runtime configuration while preserving sessions and tasks.",
          }),
        ),
    )
    .add(
      HttpApiEndpoint.post("session.wait", "/api/session/:sessionID/wait", {
        params: { sessionID: Session.ID },
        success: HttpApiSchema.NoContent,
        error: [SessionNotFoundError, ServiceUnavailableError],
      })
        .middleware(sessionLocationMiddleware)
        .annotateMerge(
          OpenApi.annotations({
            identifier: "v2.session.wait",
            summary: "Wait for session",
            description: "Wait for a session agent loop to become idle.",
          }),
        ),
    )
    .add(
      HttpApiEndpoint.post("session.revert.stage", "/api/session/:sessionID/revert/stage", {
        params: { sessionID: Session.ID },
        payload: Schema.Struct({
          messageID: SessionMessage.ID,
          boundary: Schema.Literals(["before", "after"]).pipe(Schema.optional),
          partID: Schema.String.pipe(Schema.optional),
          files: Schema.Boolean.pipe(Schema.optional),
        }),
        success: Schema.Struct({ data: Revert.State }),
        error: [MessageNotFoundError, SessionNotFoundError, UnknownError],
      })
        .middleware(sessionLocationMiddleware)
        .annotateMerge(
          OpenApi.annotations({
            identifier: "v2.session.revert.stage",
            summary: "Stage session revert",
            description: "Stage or move a reversible session boundary and optionally apply its file changes.",
          }),
        ),
    )
    .add(
      HttpApiEndpoint.post("session.revert.clear", "/api/session/:sessionID/revert/clear", {
        params: { sessionID: Session.ID },
        success: HttpApiSchema.NoContent,
        error: [SessionNotFoundError, UnknownError],
      })
        .middleware(sessionLocationMiddleware)
        .annotateMerge(OpenApi.annotations({ identifier: "v2.session.revert.clear", summary: "Clear staged revert" })),
    )
    .add(
      HttpApiEndpoint.post("session.revert.commit", "/api/session/:sessionID/revert/commit", {
        params: { sessionID: Session.ID },
        success: HttpApiSchema.NoContent,
        error: SessionNotFoundError,
      })
        .middleware(sessionLocationMiddleware)
        .annotateMerge(
          OpenApi.annotations({ identifier: "v2.session.revert.commit", summary: "Commit staged revert" }),
        ),
    )
    .add(
      HttpApiEndpoint.get("session.context", "/api/session/:sessionID/context", {
        params: { sessionID: Session.ID },
        success: Schema.Struct({ data: Schema.Array(SessionMessage.Message) }),
        error: [SessionNotFoundError, UnknownError],
      })
        .middleware(sessionLocationMiddleware)
        .annotateMerge(
          OpenApi.annotations({
            identifier: "v2.session.context",
            summary: "Get session context",
            description: "Retrieve the active context messages for a session (all messages after the last compaction).",
          }),
        ),
    )
    .add(
      HttpApiEndpoint.post("session.backgroundTasks", "/api/session/:sessionID/background-tasks", {
        params: { sessionID: Session.ID },
        success: Schema.Struct({ data: Schema.Array(Schema.String) }),
        error: SessionNotFoundError,
      })
        .middleware(sessionLocationMiddleware)
        .annotateMerge(
          OpenApi.annotations({
            identifier: "v2.session.backgroundTasks",
            summary: "Move foreground tasks to the background",
          }),
        ),
    )
    .add(
      HttpApiEndpoint.get("session.shells", "/api/session/:sessionID/shell", {
        params: { sessionID: Session.ID },
        success: Schema.Struct({ data: Schema.Array(BackgroundShell) }),
        error: SessionNotFoundError,
      })
        .middleware(sessionLocationMiddleware)
        .annotateMerge(
          OpenApi.annotations({ identifier: "v2.session.shells", summary: "List session background shells" }),
        ),
    )
    .add(
      HttpApiEndpoint.get("session.shellOutput", "/api/session/:sessionID/shell/:taskID/output", {
        params: { sessionID: Session.ID, taskID: Schema.String },
        success: Schema.Struct({ content: Schema.String, bytesTotal: NonNegativeInt }),
        error: [SessionNotFoundError, InvalidRequestError, UnknownError],
      })
        .middleware(sessionLocationMiddleware)
        .annotateMerge(
          OpenApi.annotations({
            identifier: "v2.session.shellOutput",
            summary: "Read the last 8KB of background shell output",
          }),
        ),
    )
    .add(
      HttpApiEndpoint.post("session.stopShell", "/api/session/:sessionID/shell/:taskID/stop", {
        params: { sessionID: Session.ID, taskID: Schema.String },
        success: Schema.Struct({ data: BackgroundShell }),
        error: [SessionNotFoundError, InvalidRequestError],
      })
        .middleware(sessionLocationMiddleware)
        .annotateMerge(
          OpenApi.annotations({ identifier: "v2.session.stopShell", summary: "Stop a session background shell" }),
        ),
    )
    .add(
      HttpApiEndpoint.get("session.tasks", "/api/session/:sessionID/task", {
        params: { sessionID: Session.ID },
        success: TaskList.Snapshot,
        error: SessionNotFoundError,
      })
        .middleware(sessionLocationMiddleware)
        .annotateMerge(OpenApi.annotations({ identifier: "v2.session.tasks", summary: "Get the session task list" })),
    )
    .add(
      HttpApiEndpoint.post("session.clearCompletedTasks", "/api/session/:sessionID/task/clear-completed", {
        params: { sessionID: Session.ID },
        payload: Schema.Struct({ listID: Schema.String }),
        success: Schema.Boolean,
        error: SessionNotFoundError,
      })
        .middleware(sessionLocationMiddleware)
        .annotateMerge(
          OpenApi.annotations({
            identifier: "v2.session.clearCompletedTasks",
            summary: "Clear the task list only when every task is completed",
          }),
        ),
    )
    .add(
      HttpApiEndpoint.get("session.contextRequest", "/api/session/:sessionID/context/request", {
        params: { sessionID: Session.ID },
        success: Schema.Struct({ data: Schema.NullOr(SessionContext.Request) }),
        error: SessionNotFoundError,
      })
        .middleware(sessionLocationMiddleware)
        .annotateMerge(
          OpenApi.annotations({
            identifier: "v2.session.contextRequest",
            summary: "Get provider context request",
            description: "Retrieve the latest exact request sent to the model by this server process.",
          }),
        ),
    )
    .add(
      HttpApiEndpoint.get("session.history", "/api/session/:sessionID/history", {
        params: { sessionID: Session.ID },
        query: SessionHistoryQuery,
        success: Schema.Struct({
          data: Schema.Array(SessionEvent.Durable),
          hasMore: Schema.Boolean,
        }).annotate({ identifier: "SessionHistory" }),
        error: SessionNotFoundError,
      })
        .middleware(sessionLocationMiddleware)
        .annotateMerge(
          OpenApi.annotations({
            identifier: "v2.session.history",
            summary: "Get session history",
            description:
              "Read one finite page of public durable Session events after an exclusive aggregate sequence. Newly committed events may appear on later pages.",
          }),
        ),
    )
    .add(
      HttpApiEndpoint.get("session.events", "/api/session/:sessionID/event", {
        params: { sessionID: Session.ID },
        query: {
          after: Schema.NumberFromString.pipe(Schema.decodeTo(NonNegativeInt), Schema.optional),
        },
        success: HttpApiSchema.StreamSse({ data: SessionEvent.Durable }),
        error: SessionNotFoundError,
      })
        .middleware(sessionLocationMiddleware)
        .annotateMerge(
          OpenApi.annotations({
            identifier: "v2.session.events",
            summary: "Subscribe to session events",
            description: "Replay durable events after an aggregate sequence, then continue with new durable events.",
          }),
        ),
    )
    .add(
      HttpApiEndpoint.post("session.interrupt", "/api/session/:sessionID/interrupt", {
        params: { sessionID: Session.ID },
        query: { inputIDs: Schema.Array(SessionMessage.ID).pipe(optional) },
        success: Schema.Struct({ cancelled: Schema.Array(SessionMessage.ID) }),
        error: SessionNotFoundError,
      }).annotateMerge(
        OpenApi.annotations({
          identifier: "v2.session.interrupt",
          summary: "Interrupt session execution",
          description:
            "Interrupt active execution and cancel only the specified pending interactive inputs. Returns the IDs confirmed cancelled.",
        }),
      ),
    )
    .add(
      HttpApiEndpoint.get("session.message", "/api/session/:sessionID/message/:messageID", {
        params: { sessionID: Session.ID, messageID: SessionMessage.ID },
        success: Schema.Struct({ data: SessionMessage.Message }),
        error: [SessionNotFoundError, MessageNotFoundError],
      }).annotateMerge(
        OpenApi.annotations({
          identifier: "v2.session.message",
          summary: "Get session message",
          description: "Retrieve one projected message owned by the Session.",
        }),
      ),
    )
    .annotateMerge(
      OpenApi.annotations({
        title: "sessions",
        description: "Experimental session routes.",
      }),
    )
