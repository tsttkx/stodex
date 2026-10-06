export * as SessionCommandV2 from "./command-v2"

import { Effect, Layer, Context, DateTime, Schema } from "effect"
import { EventV2 } from "@stodex-ai/core/event"
import { SessionEvent } from "@stodex-ai/core/session/event"
import { SessionV1 } from "@stodex-ai/core/v1/session"
import { AgentV2 } from "@stodex-ai/core/agent"
import { LocationServiceMap } from "@stodex-ai/core/location-service-map"
import { SessionRunnerModel } from "@stodex-ai/core/session/runner/model"
import { ModelV2 } from "@stodex-ai/core/model"
import { ProviderV2 } from "@stodex-ai/core/provider"
import { SessionV2 } from "@stodex-ai/core/session"
import { SessionMessage } from "@stodex-ai/core/session/message"
import type { PromptInput } from "@stodex-ai/schema/prompt-input"
import type { SessionPrompt } from "./prompt"
import { SessionMessageCompat } from "./message-compat"

/** Persist local output for resume without admitting a prompt or waking the model. */
export function result(
  input: Parameters<SessionPrompt.CommandExecution["result"]>[0],
  services: { events: EventV2.Interface; current: SessionV2.Interface },
) {
  return Effect.gen(function* () {
    const timestamp = yield* DateTime.now
    const userID = SessionMessage.ID.create()
    const assistantID = SessionMessage.ID.create()
    const sessionID = SessionV2.ID.make(input.sessionID)
    const session = yield* services.current.get(sessionID).pipe(Effect.orDie)
    for (const item of [
      { id: userID, text: `/${input.command}`, role: "user" },
      { id: assistantID, text: input.text, role: "assistant" },
    ] as const) {
      yield* services.events.publish(SessionEvent.Synthetic, {
        sessionID,
        messageID: item.id,
        timestamp,
        text: item.text,
        metadata: {
          modelVisible: false,
          localCommandOutput: true,
          memoryCommandOutput: true,
          displayRole: item.role,
          parentID: userID,
        },
      })
    }
    return Schema.decodeUnknownSync(SessionV1.WithParts)({
      info: {
        id: assistantID,
        sessionID,
        parentID: userID,
        role: "assistant",
        agent: input.user.agent,
        mode: input.user.agent,
        providerID: input.user.model.providerID,
        modelID: input.user.model.modelID,
        variant: input.user.model.variant,
        path: { cwd: session.location.directory, root: session.location.directory },
        cost: 0,
        tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
        time: { created: DateTime.toEpochMillis(timestamp), completed: DateTime.toEpochMillis(timestamp) },
        finish: "stop",
      },
      parts: [
        {
          id: `prt_${assistantID}_text`,
          sessionID,
          messageID: assistantID,
          type: "text",
          text: input.text,
          metadata: { localCommandOutput: true, memoryCommandOutput: true },
        },
      ],
    }) as SessionV1.WithParts
  }).pipe(Effect.uninterruptible)
}

/** Reuse command expansion; only durable admission and execution cross into V2. */
export function prompt(
  input: SessionPrompt.PromptInput,
  services: { current: SessionV2.Interface; interactive?: boolean; background?: boolean; commandEpoch?: number },
) {
  return Effect.gen(function* () {
    const sessionID = SessionV2.ID.make(input.sessionID)
    const session = yield* services.current.get(sessionID)
    if (
      services.background &&
      (session.metadata?.interactive === false ||
        (session.metadata?.agentView &&
          typeof session.metadata.agentView === "object" &&
          (("stopped" in session.metadata.agentView && session.metadata.agentView.stopped === true) ||
            ("removed" in session.metadata.agentView && session.metadata.agentView.removed === true))))
    )
      return yield* Effect.interrupt
    if (input.agent && session.agent !== input.agent)
      yield* services.current.switchAgent({ sessionID, agent: input.agent })
    if (
      input.model &&
      (input.model.providerID !== session.model?.providerID ||
        input.model.modelID !== session.model?.id ||
        input.variant !== undefined)
    )
      yield* services.current.switchModel({
        sessionID,
        model: {
          providerID: input.model.providerID,
          id: input.model.modelID,
          variant: input.variant ? ModelV2.VariantID.make(input.variant) : undefined,
        },
      })
    const subtask = input.parts.find((part) => part.type === "subtask")
    const prompt: PromptInput.Prompt = {
      ...(services.interactive === undefined ? {} : { execution: { interactive: services.interactive } }),
      text:
        input.parts.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n") ||
        (subtask ? `/${subtask.command ?? subtask.agent}` : ""),
      files: input.parts.flatMap((part) =>
        part.type === "file"
          ? [
              {
                uri: part.url,
                name: part.filename,
                source: part.source
                  ? { text: part.source.text.value, start: part.source.text.start, end: part.source.text.end }
                  : undefined,
              },
            ]
          : [],
      ),
      agents: input.parts.flatMap((part) =>
        part.type === "agent"
          ? [
              {
                name: part.name,
                source: part.source
                  ? { text: part.source.value, start: part.source.start, end: part.source.end }
                  : undefined,
              },
            ]
          : [],
      ),
      ...(subtask
        ? {
            subtask: {
              agent: subtask.agent,
              description: subtask.description,
              prompt: subtask.prompt,
              command: subtask.command,
              ...(subtask.model ? { model: { providerID: subtask.model.providerID, id: subtask.model.modelID } } : {}),
            },
          }
        : {}),
      system: input.system,
      tools: input.tools,
      format: input.format,
    }
    if (services.background) {
      const current = yield* services.current.get(sessionID)
      if (
        current.metadata?.interactive === false ||
        (services.commandEpoch !== undefined &&
          (current.metadata?.agentViewCommandEpoch ?? 0) !== services.commandEpoch)
      )
        return yield* Effect.interrupt
    }
    const admitted = yield* services.current.prompt({
      sessionID,
      id: input.messageID ? SessionMessage.ID.make(input.messageID) : undefined,
      prompt,
      resume: services.background === true,
    })
    if (services.background) {
      // A background command acknowledges durable admission, not model completion.
      // The normal Session runner owns promotion and advisory wake coalescing.
      return SessionMessageCompat.messages(
        [
          SessionMessage.User.make({
            ...admitted.prompt,
            type: "user",
            id: admitted.id,
            time: { created: admitted.timeCreated },
          }),
        ],
        yield* services.current.get(sessionID),
      )[0]!
    }
    if (admitted.promotedSeq === undefined) yield* services.current.resume(sessionID)
    if (admitted.promotedSeq !== undefined) yield* services.current.wait(sessionID)
    const transcript = SessionMessageCompat.messages(
      yield* services.current.messages({ sessionID, order: "asc" }),
      yield* services.current.get(sessionID),
    )
    const answer = transcript.findLast(
      (message) => message.info.role === "assistant" && String(message.info.parentID) === admitted.id,
    )
    if (answer) return answer
    const recorded = transcript.find((message) => String(message.info.id) === admitted.id)
    if (recorded) return recorded
    return yield* Effect.die("The admitted command did not produce a projected message")
  }).pipe(Effect.orDie)
}

export function model(
  sessionID: string,
  current: SessionV2.Interface,
  locations: Context.Service.Shape<typeof LocationServiceMap.Service>,
) {
  return Effect.gen(function* () {
    const session = yield* current.get(SessionV2.ID.make(sessionID))
    return yield* Effect.gen(function* () {
      const agents = yield* AgentV2.Service
      const models = yield* SessionRunnerModel.Service
      const resolved = yield* models.resolve(session, yield* agents.select(session.agent))
      return { providerID: ProviderV2.ID.make(resolved.provider), modelID: ModelV2.ID.make(resolved.id) }
    }).pipe(Effect.provide(locations.get(session.location).pipe(Layer.orDie)))
  }).pipe(Effect.orDie)
}
