import { SessionMessage } from "@stodex-ai/core/session/message"
import { SessionV2 } from "@stodex-ai/core/session"
import { Effect, Schema } from "effect"
import { HttpApiBuilder } from "effect/unstable/httpapi"
import { Api } from "../api"
import { InvalidCursorError, SessionNotFoundError, UnknownError } from "@stodex-ai/protocol/errors"

const DefaultMessagesLimit = 50

const Cursor = Schema.Struct({
  id: SessionMessage.ID,
  order: Schema.Union([Schema.Literal("asc"), Schema.Literal("desc")]),
  direction: Schema.Union([Schema.Literal("previous"), Schema.Literal("next")]),
})

const decodeCursor = Schema.decodeUnknownSync(Cursor)

const cursor = {
  encode(message: SessionMessage.Message, order: "asc" | "desc", direction: "previous" | "next") {
    return Buffer.from(JSON.stringify({ id: message.id, order, direction })).toString("base64url")
  },
  decode(input: string) {
    return decodeCursor(JSON.parse(Buffer.from(input, "base64url").toString("utf8")))
  },
}

export const MessageHandler = HttpApiBuilder.group(Api, "server.message", (handlers) =>
  Effect.gen(function* () {
    const session = yield* SessionV2.Service

    return handlers.handle(
      "session.messages",
      Effect.fn(function* (ctx) {
        if (ctx.query.cursor && ctx.query.order !== undefined)
          return yield* new InvalidCursorError({ message: "Cursor cannot be combined with order" })
        const decoded = yield* Effect.try({
          try: () => (ctx.query.cursor ? cursor.decode(ctx.query.cursor) : undefined),
          catch: () => new InvalidCursorError({ message: "Invalid cursor" }),
        })
        const order = decoded?.order ?? ctx.query.order ?? "desc"
        const read = (input: Parameters<typeof session.messages>[0]) => session.messages(input)
          .pipe(
            Effect.catchTag("Session.NotFoundError", (error) =>
              Effect.fail(
                new SessionNotFoundError({
                  sessionID: error.sessionID,
                  message: `Session not found: ${error.sessionID}`,
                }),
              ),
            ),
            Effect.catchTag("Session.MessageDecodeError", (error) => {
              const ref = `err_${crypto.randomUUID().slice(0, 8)}`
              return Effect.logError("failed to decode session message").pipe(
                Effect.annotateLogs({ ref, sessionID: error.sessionID, messageID: error.messageID }),
                Effect.andThen(
                  Effect.fail(
                    new UnknownError({ message: "Unexpected server error. Check server logs for details.", ref }),
                  ),
                ),
              )
            }),
          )
        const tail = ctx.query.assistantContent === "tail" && !decoded && order === "desc"
        const messages = yield* read({
          sessionID: ctx.params.sessionID,
          limit: tail ? Math.min(ctx.query.limit ?? 2, 2) : ctx.query.promptLimit ?? ctx.query.limit ?? DefaultMessagesLimit,
          order,
          assistantContent: ctx.query.assistantContent === "text" ? "text" : undefined,
          boundary: !tail && ctx.query.promptLimit !== undefined ? "prompt" : undefined,
          cursor: decoded ? { id: decoded.id, direction: decoded.direction } : undefined,
        })
        const first = messages[0]
        const last = messages.at(-1)
        const context = tail && last && last.type !== "user" && last.type !== "shell" &&
          !(last.type === "synthetic" && last.metadata?.displayRole === "user")
          ? yield* read({
              sessionID: ctx.params.sessionID,
              order: "desc",
              limit: 1,
              boundary: "previous-prompt",
              cursor: { id: last.id, direction: "next" },
            })
          : undefined
        return {
          ...(tail || ctx.query.assistantContent === "display" ? displayMessages(messages) : { data: messages }),
          ...(context?.[0] ? { promptContext: context[0] } : {}),
          cursor: {
            previous: first ? cursor.encode(first, order, "previous") : undefined,
            next: last ? cursor.encode(last, order, "next") : undefined,
          },
        }
      }),
    )
  }),
)

// A read can contain the same image in the model attachment and its structured
// result. Keep one copy on the wire. The source history and provider context
// retain both, including when the message is still active.
function displayMessages(messages: readonly SessionMessage.Message[]) {
  const imageCopies: { messageID: SessionMessage.ID; block: number; file: number }[] = []
  const data = messages.map(message => {
    if (message.type !== "assistant") return message
    const before = imageCopies.length
    const content = message.content.map((part, block) => {
      if (part.type !== "tool" || part.name.toLowerCase() !== "read" || part.state.status !== "completed") return part
      const structured = part.state.structured
      if (structured.encoding !== "base64" || typeof structured.content !== "string" || structured.content.length < 4096 ||
        typeof structured.mime !== "string" || !structured.mime.startsWith("image/")) return part
      const base64 = structured.content
      const prefix = `data:${structured.mime};base64,`
      const file = part.state.content.findIndex(item => item.type === "file" && item.mime === structured.mime &&
        item.uri.length === prefix.length + base64.length && item.uri.startsWith(prefix) && item.uri.startsWith(base64, prefix.length))
      if (file < 0) return part
      imageCopies.push({ messageID: message.id, block, file })
      return { ...part, state: { ...part.state, structured: { ...structured, content: "" } } }
    })
    return imageCopies.length === before ? message : { ...message, content }
  })
  return { data, ...(imageCopies.length ? { imageCopies } : {}) }
}
