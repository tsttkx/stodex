import { expect, test } from "bun:test"
import { Effect, Exit } from "effect"
import { AppNodeBuilder } from "@opencode-ai/core/effect/app-node-builder"
import { CrossSpawnSpawner } from "@opencode-ai/core/cross-spawn-spawner"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { BackgroundJob } from "@opencode-ai/core/background-job"
import { Database } from "@opencode-ai/core/database/database"
import { EventV2 } from "@opencode-ai/core/event"
import { AbsolutePath } from "@opencode-ai/core/schema"
import { SessionV2 } from "@opencode-ai/core/session"
import { SessionExecution } from "@opencode-ai/core/session/execution"
import { SessionInput } from "@opencode-ai/core/session/input"
import { SessionMessage } from "@opencode-ai/core/session/message"
import { AgentViewCommand } from "../../src/session/agent-view-command"
import { AgentView } from "@opencode-ai/core/session/agent-view"
import { SessionCommandV2 } from "../../src/session/command-v2"
import { MessageID, SessionID } from "../../src/session/schema"
import { tmpdirScoped } from "../fixture/fixture"

test.each(["plain prompt", "/review details"])("background transport encodes the Session ID for %s", async (text) => {
  const result = await Effect.gen(function* () {
    const transport = yield* AgentView.PromptTransport
    return transport.request({ sessionID: "ses_path/with?query#中文%25", messageID: "msg_path", text })
  }).pipe(Effect.provide(AgentViewCommand.layer), Effect.runPromise)
  expect(result.path).toBe(text.startsWith("/")
    ? "/session/ses_path%2Fwith%3Fquery%23%E4%B8%AD%E6%96%87%2525/command"
    : "/api/session/ses_path%2Fwith%3Fquery%23%E4%B8%AD%E6%96%87%2525/prompt")
  expect(result.body).toMatchObject(text.startsWith("/")
    ? { messageID: "msg_path", command: "review", arguments: "details", runtime: "v2" }
    : { id: "msg_path", prompt: { text, execution: { interactive: true } } })
})

test("background command receipts survive lost process-local jobs and reject uncertain retries", async () => {
  await Effect.gen(function* () {
    const directory = yield* tmpdirScoped({ git: true })
    const sessions = yield* SessionV2.Service
    const database = yield* Database.Service
    const jobs = yield* BackgroundJob.Service
    const session = yield* sessions.create({ location: { directory: AbsolutePath.make(directory) } })
    const input = { sessionID: SessionID.make(session.id), messageID: MessageID.ascending(), command: "count", arguments: "ORIGINAL" }
    const executions: number[] = []
    const execute = (commandEpoch: number) => Effect.gen(function* () {
      executions.push(commandEpoch)
      return yield* SessionCommandV2.prompt({ sessionID: input.sessionID, messageID: input.messageID, parts: [{ type: "text", text: "EXPANDED_ORIGINAL" }] }, { current: sessions, background: true, interactive: true, commandEpoch })
    })
    const first = yield* AgentViewCommand.make
    expect((yield* first(input, true, execute)).info.id).toBe(input.messageID)
    expect(executions).toHaveLength(1)
    yield* jobs.forget(`agent-view-command:${session.id}:${input.messageID}`)
    const recovered = yield* AgentViewCommand.make
    expect((yield* recovered(input, true, execute)).info.id).toBe(input.messageID)
    expect(executions).toHaveLength(1)
    expect((yield* recovered({ ...input, arguments: "CHANGED" }, true, execute).pipe(Effect.flip)).message).toContain("different request")
    const other = yield* sessions.create({ location: session.location })
    expect((yield* recovered({ ...input, sessionID: SessionID.make(other.id) }, true, execute).pipe(Effect.flip)).message).toContain("another admitted request")
    expect(executions).toHaveLength(1)
    expect((yield* SessionInput.find(database.db, SessionMessage.ID.make(input.messageID)))?.prompt.text).toBe("EXPANDED_ORIGINAL")
    const failed = { ...input, messageID: MessageID.ascending() }
    const fail = () => Effect.sync(() => executions.push(99)).pipe(Effect.andThen(Effect.fail(new Error("shell failed after its side effect"))))
    expect((yield* first(failed, true, fail).pipe(Effect.flip)).message).toContain("shell failed")
    yield* jobs.forget(`agent-view-command:${session.id}:${failed.messageID}`)
    expect((yield* recovered(failed, true, fail).pipe(Effect.flip)).message).toContain("cannot be safely repeated")
    expect(executions).toEqual([0, 99])
    expect(yield* SessionInput.find(database.db, SessionMessage.ID.make(failed.messageID))).toBeUndefined()
    yield* sessions.closeRuntime(other.id)
    yield* sessions.openRuntime(other.id)
    const staleID = MessageID.ascending()
    const stale = yield* SessionCommandV2.prompt({
      sessionID: SessionID.make(other.id),
      messageID: staleID,
      parts: [{ type: "text", text: "OLD_COMMAND_AFTER_REOPEN" }],
    }, { current: sessions, background: true, interactive: true, commandEpoch: 0 }).pipe(Effect.exit)
    expect(Exit.hasInterrupts(stale)).toBe(true)
    expect(yield* SessionInput.find(database.db, SessionMessage.ID.make(staleID))).toBeUndefined()
  }).pipe(
    Effect.scoped,
    Effect.provide(AppNodeBuilder.build(LayerNode.group([SessionV2.node, Database.node, EventV2.node, BackgroundJob.node, CrossSpawnSpawner.node]), [[SessionExecution.node, SessionExecution.noopLayer]])),
    Effect.runPromise,
  )
}, 30_000)
