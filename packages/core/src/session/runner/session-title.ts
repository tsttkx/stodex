import { LLM, LLMEvent, type LLMClientShape } from "@opencode-ai/llm"
import { DateTime, Effect, Schema } from "effect"
import type { EventV2 } from "../../event"
import { SessionEvent } from "../event"
import type { SessionSchema } from "../schema"
import type { SessionStore } from "../store"
import type { SessionRunnerModel } from "./model"

const SESSION_TITLE_PROMPT = `Generate a concise, sentence-case title (3-7 words) that captures the main topic or goal of this coding session. The title should be clear enough that the user recognizes the session in a list. Use sentence case: capitalize only the first word and proper nouns.

Return JSON with a single "title" field.
Use the language of the user's task. Base the title on a concrete request, not greetings, readiness, or starting a conversation. If no concrete topic is present, return {"title":""} so a later task can supply the title.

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
  // Older sessions stored these opening-only model titles permanently.
  return DEFAULT_TITLE.test(title) || /^(?:Start a friendly conversation|Start a new conversation|Start coding session|Awaiting coding task|\/exit)$/i.test(title.trim())
}

export function isSessionTitlePrompt(text: string) {
  const trimmed = text.trim()
  return trimmed.length > 0 && !trimmed.startsWith("/") && !/^(?:[a-z]|h(?:i+|e+l+o*|ey+)|你好|您好)[!！.。\s]*$/i.test(trimmed) && !SYNTHETIC_PROMPT_PREFIXES.some((prefix) => trimmed.startsWith(prefix))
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
  if (!session || session.parentID || session.metadata?.manualTitle === session.title || !isDefaultSessionTitle(session.title)) return true
  const history = (yield* input.store.context(input.sessionID))
    .filter((message) => message.type === "user")
    .filter((message) => isSessionTitlePrompt(message.text))
    .map((message) => message.text)
  // A resumed session may be steered with only "continue". Include its actual
  // requests so repairing an old opening title does not name that steering word.
  const prompts = [...history.slice(0, 10), input.text.trim()]
    .filter((text, index, texts) => texts.indexOf(text) === index)
  const response = yield* input.llm.generate(
    LLM.request({
      model: yield* input.models.resolveHook(session),
      querySource: "generate_session_title",
      thinking: { type: "disabled" },
      system: SESSION_TITLE_PROMPT,
      prompt: prompts.map((text) => text.slice(0, 1000)).join("\n\n"),
      responseFormat: { type: "json", schema: TITLE_SCHEMA },
    }),
  )
  const failure = response.events.find(LLMEvent.is.providerError)
  if (failure) return yield* Effect.fail(new Error(failure.message))
  const title = decodeTitle(response.text).valueOrUndefined?.title.trim()
  if (title === undefined) return yield* Effect.fail(new Error("Session title response did not contain a title"))
  if (!title || isDefaultSessionTitle(title)) return false

  const current = yield* input.store.get(input.sessionID)
  if (!current || current.parentID || current.title !== session.title || current.metadata?.manualTitle === current.title) return true
  yield* input.events.publish(SessionEvent.TitleUpdated, {
    sessionID: input.sessionID,
    timestamp: yield* DateTime.now,
    previousTitle: current.title,
    title,
  })
  return true
})
