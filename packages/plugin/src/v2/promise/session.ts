import type {
  ModelMessage,
  ModelMessagePart,
  RequestMessage,
  RequestModel,
  SessionHookSpec,
} from "../effect/session.js"
import type { Hooks } from "./registration.js"

export type { ModelMessage, ModelMessagePart, RequestMessage, RequestModel, SessionHookSpec }

export type SessionHooks = Hooks<SessionHookSpec>
