import { beforeEach, describe, expect } from "bun:test"
import { AppNodeBuilder } from "@opencode-ai/core/effect/app-node-builder"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { Database } from "@opencode-ai/core/database/database"
import { EventV2 } from "@opencode-ai/core/event"
import { ProjectV2 } from "@opencode-ai/core/project"
import { AbsolutePath } from "@opencode-ai/core/schema"
import { SessionV2 } from "@opencode-ai/core/session"
import { SessionEvent } from "@opencode-ai/core/session/event"
import { SessionExecution } from "@opencode-ai/core/session/execution"
import { SessionProjector } from "@opencode-ai/core/session/projector"
import { SessionShell } from "@opencode-ai/core/session/shell"
import { SessionStore } from "@opencode-ai/core/session/store"
import { DateTime, Effect, Layer } from "effect"
import { testEffect } from "./lib/effect"

const calls: SessionShell.Input[] = []
const projects = Layer.succeed(
  ProjectV2.Service,
  ProjectV2.Service.of({
    resolve: (directory) => Effect.succeed({ id: ProjectV2.ID.global, directory }),
    directories: () => Effect.succeed([]),
    commit: () => Effect.void,
  }),
)
const execution = Layer.effect(
  SessionExecution.Service,
  Effect.gen(function* () {
    const events = yield* EventV2.Service
    return SessionExecution.Service.of({
      summarize: () => Effect.die("unused"),
      active: Effect.succeed(new Set()),
      resume: () => Effect.void,
      wait: () => Effect.void,
      compact: () => Effect.void,
      shell: (input) =>
        Effect.gen(function* () {
          calls.push(input)
          yield* events.publish(
            SessionEvent.Shell.Started,
            {
              sessionID: input.sessionID,
              messageID: input.messageID,
              timestamp: yield* DateTime.now,
              callID: input.callID,
              command: input.command,
              resume: input.resume,
            },
            { id: input.id },
          )
        }),
      wake: () => Effect.void,
      interrupt: () => Effect.void,
    })
  }),
)
const it = testEffect(
  AppNodeBuilder.build(
    LayerNode.group([Database.node, EventV2.node, SessionProjector.node, SessionStore.node, SessionV2.node]),
    [
      [ProjectV2.node, projects],
      [SessionExecution.node, execution],
    ],
  ),
)
const location = { directory: AbsolutePath.make(process.cwd()) }

beforeEach(() => {
  calls.length = 0
})

describe("Session shell durable retry", () => {
  it.effect("does not rerun an exact retry with an incomplete durable Started boundary", () =>
    Effect.gen(function* () {
      const session = yield* SessionV2.Service
      const created = yield* session.create({ location })
      const id = EventV2.ID.create()

      yield* session.shell({ id, sessionID: created.id, command: "echo exact", resume: false })
      yield* session.shell({ id, sessionID: created.id, command: "echo exact", resume: false })

      expect(calls).toHaveLength(1)
      const message = yield* session.message({ sessionID: created.id, messageID: calls[0]!.messageID })
      expect(message).toMatchObject({
        type: "shell",
        callID: id,
        command: "echo exact",
      })
      if (message?.type !== "shell") throw new Error("expected shell message")
      expect(message?.time.completed).toBeUndefined()
    }),
  )

  it.effect("rejects command and resume-mode conflicts for a reused event ID", () =>
    Effect.gen(function* () {
      const session = yield* SessionV2.Service
      const created = yield* session.create({ location })
      const id = EventV2.ID.create()
      yield* session.shell({ id, sessionID: created.id, command: "echo exact", resume: false })

      const commandConflict = yield* session
        .shell({ id, sessionID: created.id, command: "echo changed", resume: false })
        .pipe(Effect.flip)
      const resumeConflict = yield* session
        .shell({ id, sessionID: created.id, command: "echo exact", resume: true })
        .pipe(Effect.flip)

      expect(commandConflict).toEqual(new SessionV2.ShellConflictError({ sessionID: created.id, eventID: id }))
      expect(resumeConflict).toEqual(new SessionV2.ShellConflictError({ sessionID: created.id, eventID: id }))
      expect(calls).toHaveLength(1)
    }),
  )

  it.effect("rejects a reused event ID owned by another Session", () =>
    Effect.gen(function* () {
      const session = yield* SessionV2.Service
      const first = yield* session.create({ location })
      const second = yield* session.create({ location })
      const id = EventV2.ID.create()
      yield* session.shell({ id, sessionID: first.id, command: "echo exact", resume: false })

      expect(
        yield* session.shell({ id, sessionID: second.id, command: "echo exact", resume: false }).pipe(Effect.flip),
      ).toEqual(new SessionV2.ShellConflictError({ sessionID: second.id, eventID: id }))
      expect(calls).toHaveLength(1)
    }),
  )
})
