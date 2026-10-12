import { Cause, Effect, Scope, type Schema } from "effect"
import { Database } from "@stodex-ai/core/database/database"
import { EventV2 } from "@stodex-ai/core/event"
import { SessionV2 } from "@stodex-ai/core/session"
import { SessionInput } from "@stodex-ai/core/session/input"
import { SessionV1 } from "@stodex-ai/core/v1/session"
import { SessionStatusEvent } from "@stodex-ai/schema/session-status-event"
import { KeyedMutex } from "@stodex-ai/core/effect/keyed-mutex"
import type { AgentHost } from "@stodex-ai/core/session/agent-host"
import type { WebPrompt } from "./routes/instance/httpapi/groups/web-connection"
import { WebSessionHost } from "@stodex-ai/core/session/web-host"
import { SessionHost } from "@/cli/session-host"

/** Admission belongs to the live server; execution stays on the Session's owner. */
export const makeWebSessionSubmit = (hosts: AgentHost.Interface) =>
  Effect.gen(function* () {
    const sessions = yield* SessionV2.Service
    const database = yield* Database.Service
    const events = yield* EventV2.Service
    const scope = yield* Scope.Scope
    const pending = new Set<string>()
    const mutex = KeyedMutex.makeUnsafe<SessionV2.ID>()

    return (input: Schema.Schema.Type<typeof WebPrompt> & { sessionID: SessionV2.ID }) =>
      mutex.withLock(input.sessionID)(
        Effect.gen(function* () {
          const started = performance.now()
          const session = yield* sessions.get(input.sessionID)
          // This route is for a newly submitted root conversation, never Workflow
          // members whose placement and permissions are owned by their coordinator.
          if (session.parentID || session.metadata?.staticWorkflow || session.metadata?.dynamicWorkflow)
            return yield* Effect.fail(new Error("Web prompt handoff requires an ordinary root session"))
          const previous = yield* SessionInput.find(database.db, input.id)
          if (!previous) {
            yield* sessions.switchModel({ sessionID: session.id, model: input.model })
            if (session.agent !== input.agent)
              yield* sessions.switchAgent({ sessionID: session.id, agent: input.agent })
          }
          const admitted = yield* sessions.prompt({ ...input, resume: false })
          yield* Effect.logInfo("session latency", {
            sessionID: session.id,
            inputID: input.id,
            stage: "admitted",
            elapsedMs: Math.round(performance.now() - started),
          })
          const key = `${session.id}:${input.id}`
          if (
            admitted.promotedSeq !== undefined ||
            admitted.cancelledSeq !== undefined ||
            admitted.held ||
            pending.has(key)
          )
            return admitted
          pending.add(key)
          yield* Effect.gen(function* () {
            const owner = process.env.STODEX_HOST_SESSION_ID
            const target = WebSessionHost.owner(session)
            if (!owner || owner === target) {
              if (owner && owner !== session.id) yield* Effect.promise(() => SessionHost.share(SessionV2.ID.make(owner)))
              yield* sessions.activateInput({ sessionID: session.id, id: input.id })
              return
            }
            const placement = target === session.id ? session : yield* sessions.get(SessionV2.ID.make(target))
            const host = yield* hosts.ensure({ sessionID: placement.id, directory: placement.location.directory })
            if (target !== session.id) yield* Effect.promise(() => SessionHost.share(placement.id))
            yield* Effect.logInfo("session latency", {
              sessionID: session.id,
              inputID: input.id,
              stage: "host-ready",
              elapsedMs: Math.round(performance.now() - started),
            })
            yield* Effect.tryPromise(async () => {
              const response = await fetch(`${host.url}/api/session/${session.id}/input/${input.id}/activate`, {
                method: "POST",
                headers: host.headers,
                redirect: "error",
                signal: AbortSignal.timeout(30_000),
              })
              if (!response.ok) throw new Error(`Saved prompt activation failed (${response.status})`)
            })
          }).pipe(
            Effect.catchCause((cause) =>
              Effect.gen(function* () {
                if (Cause.hasInterruptsOnly(cause)) return
                yield* Effect.logWarning("saved Web prompt could not start", {
                  sessionID: session.id,
                  inputID: input.id,
                  cause,
                })
                yield* events.publish(SessionV1.Event.Error, {
                  sessionID: session.id,
                  error: {
                    name: "UnknownError",
                    data: {
                      message: `Your message was saved, but its session could not start: ${Cause.pretty(cause)}`,
                    },
                  },
                })
                yield* events.publish(
                  SessionStatusEvent.Status,
                  { sessionID: session.id, status: { type: "idle" } },
                  { location: session.location },
                )
              }),
            ),
            Effect.ensuring(Effect.sync(() => pending.delete(key))),
            Effect.interruptible,
            Effect.forkIn(scope),
          )
          return admitted
        }).pipe(Effect.uninterruptible),
      )
  })
