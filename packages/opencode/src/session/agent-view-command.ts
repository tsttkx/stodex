export * as AgentViewCommand from "./agent-view-command"

import { createHash } from "node:crypto"
import { Context, Effect, Layer, Schema } from "effect"
import { AgentView } from "@opencode-ai/core/session/agent-view"
import { BackgroundJob } from "@opencode-ai/core/background-job"
import { Database } from "@opencode-ai/core/database/database"
import { EventV2 } from "@opencode-ai/core/event"
import { KeyedMutex } from "@opencode-ai/core/effect/keyed-mutex"
import { makeGlobalNode } from "@opencode-ai/core/effect/app-node"
import { SessionV2 } from "@opencode-ai/core/session"
import { SessionInput } from "@opencode-ai/core/session/input"
import { SessionMessage } from "@opencode-ai/core/session/message"
import { updateMetadata } from "@opencode-ai/core/session/info"
import { SessionV1 } from "@opencode-ai/core/v1/session"
import { SessionPrompt } from "./prompt"
import { SessionMessageCompat } from "./message-compat"

export const layer = Layer.succeed(AgentView.PromptTransport, {
  request: input => {
    const command = /^\/([^\s]+)(?:\s+([\s\S]*))?$/.exec(input.text.trimStart())
    if (command) return {
      path: `/session/${encodeURIComponent(input.sessionID)}/command`,
      body: { messageID: input.messageID, command: command[1], arguments: command[2] ?? "", runtime: "v2" },
      headers: { "x-stodex-interactive": "true", "x-stodex-background-dispatch": "true" },
    }
    return {
      path: `/api/session/${encodeURIComponent(input.sessionID)}/prompt`,
      body: { id: input.messageID, prompt: { text: input.text, execution: { interactive: true } } },
    }
  },
})

/** Claim command expansion before its shell templates or hooks can have side effects. */
export const make = Effect.gen(function* () {
  const database = yield* Database.Service
  const events = yield* EventV2.Service
  const sessions = yield* SessionV2.Service
  const jobs = yield* BackgroundJob.Service
  const locks = KeyedMutex.makeUnsafe<string>()
  const claims = Schema.Record(Schema.String, Schema.String)
  return (input: SessionPrompt.CommandInput, interactive: boolean, execute: (epoch: number) => Effect.Effect<SessionV1.WithParts, unknown>) => Effect.gen(function* () {
    if (!input.messageID) return yield* Effect.fail(new Error("Background commands require a message ID"))
    const sessionID = SessionV2.ID.make(input.sessionID)
    const messageID = SessionMessage.ID.make(input.messageID)
    const hash = createHash("sha256").update(JSON.stringify({ input: Schema.encodeSync(SessionPrompt.CommandInput)(input), interactive })).digest("hex")
    const id = `agent-view-command:${sessionID}:${messageID}`
    const admitted = yield* locks.withLock(id)(Effect.gen(function* () {
      const session = yield* sessions.get(sessionID)
      const previous = Schema.decodeUnknownOption(claims)(session.metadata?.agentViewCommands).valueOrUndefined ?? {}
      if (previous[messageID] !== undefined && previous[messageID] !== hash)
        return yield* Effect.fail(new Error("This background command message ID belongs to a different request"))
      const admitted = yield* SessionInput.find(database.db, messageID)
      if (admitted) {
        if (admitted.sessionID !== sessionID || previous[messageID] !== hash)
          return yield* Effect.fail(new Error("This message ID already belongs to another admitted request"))
        return admitted
      }
      const job = yield* jobs.get(id)
      if (job) return undefined
      if (previous[messageID] !== undefined)
        return yield* Effect.fail(new Error("The previous command expansion was interrupted before admission; it cannot be safely repeated automatically"))
      if (session.metadata?.interactive === false || (session.metadata?.agentView && typeof session.metadata.agentView === "object" &&
        (("stopped" in session.metadata.agentView && session.metadata.agentView.stopped === true) ||
          ("removed" in session.metadata.agentView && session.metadata.agentView.removed === true))))
        return yield* Effect.fail(new Error("This background session is stopped"))
      const epoch = typeof session.metadata?.agentViewCommandEpoch === "number" ? session.metadata.agentViewCommandEpoch : 0
      // Persist before executing anything. After a Host crash, an uncertain shell
      // operation must never be silently repeated with this same request ID.
      yield* updateMetadata(database, events, sessionID, metadata => ({
        ...metadata,
        agentViewCommands: { ...(Schema.decodeUnknownOption(claims)(metadata.agentViewCommands).valueOrUndefined ?? {}), [messageID]: hash },
      }))
      yield* jobs.start({
        id,
        type: "agent-view-command",
        metadata: { sessionId: sessionID, sessionID, agentViewCommand: true },
        run: Effect.gen(function* () {
          const current = yield* sessions.get(sessionID)
          if ((current.metadata?.agentViewCommandEpoch ?? 0) !== epoch || current.metadata?.interactive === false || (current.metadata?.agentView && typeof current.metadata.agentView === "object" &&
            (("stopped" in current.metadata.agentView && current.metadata.agentView.stopped === true) ||
              ("removed" in current.metadata.agentView && current.metadata.agentView.removed === true))))
            return yield* Effect.interrupt
          return JSON.stringify(yield* execute(epoch))
        }).pipe(Effect.interruptible),
      })
      return undefined
    }).pipe(Effect.uninterruptible))
    if (admitted) return SessionMessageCompat.messages([SessionMessage.User.make({
      ...admitted.prompt, type: "user", id: admitted.id, time: { created: admitted.timeCreated },
    })], yield* sessions.get(sessionID))[0]!
    const result = yield* jobs.wait({ id })
    if (result.info?.status === "cancelled")
      return yield* Effect.fail(new Error("Background command expansion was cancelled; it will not be repeated"))
    if (result.info?.status !== "completed" || result.info.output === undefined)
      return yield* Effect.fail(new Error(result.info?.error ?? "Background command expansion failed before admission"))
    return yield* Schema.decodeUnknownEffect(Schema.UnknownFromJsonString.pipe(Schema.decodeTo(SessionV1.WithParts)))(result.info.output)
  })
})

export class Service extends Context.Service<Service, Effect.Success<typeof make>>()("@opencode/AgentViewCommand") {}

export const node = makeGlobalNode({
  service: Service,
  layer: Layer.effect(Service, make),
  deps: [Database.node, EventV2.node, SessionV2.node, BackgroundJob.node],
})
