import { LLM, LLMEvent, type LLMClientShape } from "@opencode-ai/llm"
import { DateTime, Effect, Schema } from "effect"
import type { EventV2 } from "../../event"
import { SessionEvent } from "../event"
import type { SessionSchema } from "../schema"
import type { SessionStore } from "../store"
import type { SessionRunnerModel } from "./model"

const SESSION_TITLE_PROMPT = `Generate a concise, sentence-case title (3-7 words) that captures the main topic or goal of this coding session. The title should be clear enough that the user recognizes the session in a list. Use sentence case: capitalize only the first word and proper nouns.

Return JSON with a single "title" field.

Good examples:
{"title": "Fix login button on mobile"}
{"title": "Add OAuth authentication"}
{"title": "Debug failing CI tests"}
{"title": "Refactor API client error handling"}

Bad (too vague): {"title": "Code changes"}
Bad (too long): {"title": "Investigate and fix the issue where the login button does not respond on mobile devices"}
Bad (wrong case): {"title": "Fix Login Button On Mobile"}`

const TITLE_SCHEMA = {
  type: "object",
  properties: { title: { type: "string" } },
  required: ["title"],
  additionalProperties: false,
} as const
const decodeTitle = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ title: Schema.String })),
)
const DEFAULT_TITLE = /^(New session - |Child session - )\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/
const SYNTHETIC_PROMPT_PREFIXES = [
  "<local-command-stdout>",
  "<command-message>",
  "<command-name>",
  "<bash-input>",
] as const

export function isDefaultSessionTitle(title: string) {
  return DEFAULT_TITLE.test(title)
}

export function isSessionTitlePrompt(text: string) {
  const trimmed = text.trim()
  return trimmed.length > 0 && !SYNTHETIC_PROMPT_PREFIXES.some((prefix) => trimmed.startsWith(prefix))
}

export const generateSessionTitle = Effect.fn("SessionRunner.generateSessionTitle")(function* (input: {
  sessionID: SessionSchema.ID
  text: string
  llm: LLMClientShape
  models: SessionRunnerModel.Interface
  store: SessionStore.Interface
  events: EventV2.Interface
}) {
  const session = yield* input.store.get(input.sessionID)
  if (!session || session.parentID || !isDefaultSessionTitle(session.title)) return
  const response = yield* input.llm.generate(
    LLM.request({
      model: yield* input.models.resolveHook(session),
      querySource: "generate_session_title",
      thinking: { type: "disabled" },
      system: SESSION_TITLE_PROMPT,
      prompt: input.text.trim(),
      responseFormat: { type: "json", schema: TITLE_SCHEMA },
    }),
  )
  const failure = response.events.find(LLMEvent.is.providerError)
  if (failure) return yield* Effect.fail(new Error(failure.message))
  const title = decodeTitle(response.text).valueOrUndefined?.title.trim()
  if (!title) return yield* Effect.fail(new Error("Session title response did not contain a title"))

  const current = yield* input.store.get(input.sessionID)
  if (!current || current.parentID || !isDefaultSessionTitle(current.title)) return
  yield* input.events.publish(SessionEvent.TitleUpdated, {
    sessionID: input.sessionID,
    timestamp: yield* DateTime.now,
    previousTitle: current.title,
    title,
  })
})
