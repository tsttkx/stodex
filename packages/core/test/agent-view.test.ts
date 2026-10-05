import { expect, test } from "bun:test"
import path from "node:path"
import { mkdir } from "node:fs/promises"
import { DateTime, Deferred, Effect, Fiber, Layer, Schema, Stream } from "effect"
import { LLMClient, LLMEvent, LLMResponse, Model } from "@opencode-ai/llm"
import { route } from "@opencode-ai/llm/protocols/openai-chat"
import { AgentV2 } from "../src/agent"
import { BackgroundJob } from "../src/background-job"
import { AppNodeBuilder } from "../src/effect/app-node-builder"
import { LayerNodePlatform } from "../src/effect/app-node-platform"
import { LayerNode } from "../src/effect/layer-node"
import { Global } from "../src/global"
import { Git } from "../src/git"
import { Database } from "../src/database/database"
import { EventV2 } from "../src/event"
import { LocationServiceMap } from "../src/location-service-map"
import { ModelV2 } from "../src/model"
import { ProviderV2 } from "../src/provider"
import { QuestionV2 } from "../src/question"
import { AbsolutePath } from "../src/schema"
import { SessionV2 } from "../src/session"
import { AgentView } from "../src/session/agent-view"
import { AgentHost } from "../src/session/agent-host"
import { SessionCopy } from "../src/session/copy"
import { SessionEvent } from "../src/session/event"
import { SessionMessage } from "../src/session/message"
import { SessionInput } from "../src/session/input"
import { Prompt } from "../src/session/prompt"
import { SessionSchema } from "../src/session/schema"
import { SessionStore } from "../src/session/store"
import { SessionExecution } from "../src/session/execution"
import { SessionExecutionLocal } from "../src/session/execution/local"
import { SessionRunnerModel } from "../src/session/runner/model"
import { Snapshot } from "../src/snapshot"
import { SystemContextBuiltIns } from "../src/system-context/builtins"
import { tmpdir } from "./fixture/tmpdir"

test("Agent View observes host work before completion, including disconnected list and peek", async () => {
  await using temp = await tmpdir()
  const config = path.join(temp.path, "config")
  await mkdir(config)
  await Bun.write(path.join(config, "stodex.json"), JSON.stringify({ autoMemoryEnabled: false, autoDreamEnabled: false }))
  const observations = new Map<string, Pick<AgentView.Info, "status" | "preview">>()
  const calls: Array<{ sessionID: string; connected: boolean; descendants?: ReadonlySet<string> }> = []
  const failures = new Set<string>()
  const connections: AgentHost.Connection[] = []
  await Effect.gen(function* () {
    const sessions = yield* SessionV2.Service
    const events = yield* EventV2.Service
    const view = yield* AgentView.Service
    const jobs = yield* BackgroundJob.Service
    const locations = yield* LocationServiceMap.Service
    const root = yield* sessions.create({
      location: { directory: AbsolutePath.make(temp.path) },
      metadata: { agentView: { background: true, sourceDirectory: temp.path, createdAt: 12, pinned: false } },
    })
    const child = yield* sessions.create({ location: root.location, parentID: root.id })
    const other = yield* sessions.create({ location: root.location })
    const assistantMessageID = SessionMessage.ID.create()
    yield* events.publish(SessionEvent.Step.Started, {
      sessionID: root.id, assistantMessageID, agent: "build",
      model: { providerID: ProviderV2.ID.make("controlled"), id: ModelV2.ID.make("agent-view-test") },
      timestamp: yield* DateTime.now,
    })
    yield* events.publish(SessionEvent.Step.Ended, {
      sessionID: root.id, assistantMessageID, finish: "stop", cost: 0,
      tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
      timestamp: yield* DateTime.now,
    })
    expect((yield* view.status(root.id)).status).toBe("completed")
    observations.set(root.id, { status: "working", preview: "Static Workflow is planning" })
    expect(yield* view.status(root.id)).toMatchObject({ status: "working", preview: "Static Workflow is planning" })
    expect(calls.at(-1)?.descendants).toEqual(new Set([root.id, child.id]))
    expect((yield* view.status(other.id)).status).toBe("idle")

    const questions = yield* Effect.gen(function* () { return yield* QuestionV2.Service }).pipe(
      Effect.provide(locations.get(root.location).pipe(Layer.orDie)),
    )
    const question = yield* questions.ask({
      sessionID: child.id,
      questions: [{ header: "Plan", question: "Confirm the blueprint?", options: [{ label: "Confirm", description: "Proceed" }] }],
    }).pipe(Effect.forkScoped)
    const pending = yield* questions.list().pipe(Effect.repeat({ until: items => items.length > 0 }))
    expect(yield* view.status(root.id)).toMatchObject({ status: "needs_input", preview: "Confirm the blueprint?" })
    yield* questions.reply({ requestID: pending[0]!.id, answers: [["Confirm"]] })
    yield* Fiber.join(question)

    observations.set(root.id, { status: "idle", preview: "Static Workflow paused" })
    const running = yield* jobs.start({ type: "agent", metadata: { sessionID: child.id }, run: Effect.never })
    expect((yield* view.status(root.id)).status).toBe("working")
    yield* jobs.cancel(running.id)
    expect(yield* view.status(root.id)).toMatchObject({ status: "idle", preview: "Static Workflow paused" })
    expect((yield* view.list()).find(item => item.sessionID === root.id)).toMatchObject({
      status: "idle", connected: false, preview: "Static Workflow paused",
    })
    expect(calls.at(-1)).toMatchObject({ sessionID: root.id, connected: false })
    expect(calls.at(-1)?.descendants).toBeUndefined()
    expect((yield* view.peek(root.id)).info.status).toBe("idle")

    connections.push({ sessionID: root.id, hostID: "unavailable", pid: process.pid + 1,
      url: "http://127.0.0.1:1", headers: {}, directory: temp.path, version: "test", background: true })
    expect((yield* view.list())[0]).toMatchObject({ status: "idle", connected: false })
    expect((yield* view.peek(root.id)).info).toMatchObject({ status: "idle", connected: false })
    connections.length = 0
    failures.add(root.id)
    expect(yield* view.status(root.id)).toMatchObject({
      status: "idle", preview: "Workflow status unavailable; retrying", error: "Workflow state unavailable",
    })
    const healthy = yield* sessions.create({
      location: root.location,
      metadata: { agentView: { background: true, sourceDirectory: temp.path, createdAt: 13, pinned: false } },
    })
    expect(yield* view.list()).toEqual(expect.arrayContaining([
      expect.objectContaining({ sessionID: root.id, status: "idle", error: "Workflow state unavailable" }),
      expect.objectContaining({ sessionID: healthy.id, status: "idle" }),
    ]))
    expect((yield* view.peek(root.id)).info).toMatchObject({ status: "idle", error: "Workflow state unavailable" })
    failures.clear()
    observations.delete(root.id)
    expect((yield* view.status(root.id)).status).toBe("completed")
    expect((yield* view.list()).find(item => item.sessionID === root.id)?.error).toBeUndefined()
    yield* view.stop(root.id)
    observations.set(root.id, { status: "working" })
    expect((yield* view.status(root.id)).status).toBe("stopped")
  }).pipe(
    Effect.provide(AppNodeBuilder.build(
      LayerNode.group([AgentView.node, SessionV2.node, EventV2.node, BackgroundJob.node, LocationServiceMap.node]),
      [
        [Global.node, Global.layerWith({ config, data: path.join(temp.path, "data") })],
        [AgentView.activityNode, Layer.succeed(AgentView.Activity, {
          read: input => {
            calls.push(input)
            return failures.has(input.sessionID)
              ? Effect.fail(new AgentView.Error({ message: "Workflow state unavailable" }))
              : Effect.succeed(observations.get(input.sessionID))
          },
        })],
        [AgentHost.node, Layer.succeed(AgentHost.Service, AgentHost.Service.of({
          ensure: () => Effect.die("unused"), list: () => Effect.succeed(connections),
          retain: () => Effect.die("unused"), stop: () => Effect.die("unused"),
        }))],
        [SessionExecution.node, SessionExecutionLocal.node],
        [Snapshot.node, Snapshot.noopLayer],
        [SystemContextBuiltIns.node, Layer.empty],
      ],
    )),
    Effect.scoped,
    Effect.timeout("20 seconds"),
    Effect.runPromise,
  )
}, 30_000)

const final: LLMEvent[] = [
  LLMEvent.stepStart({ index: 0 }),
  LLMEvent.textStart({ id: "answer" }),
  LLMEvent.textDelta({ id: "answer", text: "ACTUAL_FINISHED" }),
  LLMEvent.textEnd({ id: "answer" }),
  LLMEvent.stepFinish({ index: 0, reason: "stop" }),
  LLMEvent.finish({ reason: "stop" }),
]

test("Agent View uses the live runner and questions, survives detach, and preserves history when hidden", async () => {
  await using temp = await tmpdir()
  const config = path.join(temp.path, "config")
  await mkdir(config)
  await Bun.write(
    path.join(config, "stodex.json"),
    JSON.stringify({ autoMemoryEnabled: false, autoDreamEnabled: false }),
  )
  const started = Deferred.makeUnsafe<void>()
  const release = Deferred.makeUnsafe<void>()
  const calls: string[] = []
  const hostState = {
    connections: [] as AgentHost.Connection[],
    failStop: false,
    stopped: [] as string[],
    retained: [] as boolean[],
    url: undefined as string | undefined,
  }
  const model = Model.make({ id: "agent-view-test", provider: "controlled", route })
  await Effect.gen(function* () {
    const sessions = yield* SessionV2.Service
    const view = yield* AgentView.Service
    const locations = yield* LocationServiceMap.Service
    const events = yield* EventV2.Service
    const session = yield* sessions.create({
      title: "background-one",
      agent: AgentV2.ID.make("build"),
      location: { directory: AbsolutePath.make(temp.path) },
      metadata: {
        keepMe: 123,
        agentView: { background: true, sourceDirectory: temp.path, createdAt: 12, pinned: false },
      },
    })
    expect((yield* view.status(session.id)).status).toBe("idle")
    yield* sessions.prompt({ sessionID: session.id, prompt: { text: "run once" } })
    yield* Deferred.await(started)
    expect((yield* view.status(session.id)).status).toBe("working")
    yield* sessions.closeRuntime(session.id)
    expect((yield* sessions.active).has(session.id)).toBe(true)
    expect(calls).toHaveLength(1)
    const questions = yield* Effect.gen(function* () {
      return yield* QuestionV2.Service
    }).pipe(Effect.provide(locations.get(session.location).pipe(Layer.orDie)))
    const ask = yield* questions
      .ask({
        sessionID: session.id,
        questions: [
          {
            header: "Review",
            question: "Continue?",
            options: [{ label: "Continue", description: "Continue the task" }],
          },
        ],
      })
      .pipe(Effect.forkScoped)
    const pending = yield* Effect.gen(function* () {
      const values = yield* questions.list()
      if (!values[0]) {
        yield* Effect.yieldNow
        return undefined
      }
      return values[0]
    }).pipe(Effect.repeat({ until: (value) => value !== undefined }))
    expect((yield* view.status(session.id)).status).toBe("needs_input")
    expect((yield* view.status(session.id)).preview).toBe("Continue?")
    expect((yield* view.requests(session.id)).questions[0]?.id).toBe(pending!.id)
    yield* view.answer(session.id, { kind: "question", requestID: pending!.id, answers: [["Continue"]] })
    yield* Fiber.join(ask)
    expect(
      (yield* view
        .answer(session.id, { kind: "question", requestID: pending!.id, answers: [["Continue"]] })
        .pipe(Effect.flip)).message,
    ).toContain("no longer pending")
    for (const force of [false, true]) {
      const closing = yield* sessions.create({
        agent: AgentV2.ID.make("build"),
        location: session.location,
        metadata: force
          ? { agentView: { background: true, sourceDirectory: temp.path, createdAt: 12, pinned: false } }
          : {},
      })
      const before = calls.length
      yield* sessions.prompt({ sessionID: closing.id, prompt: { text: "stop this request" } })
      yield* Effect.yieldNow.pipe(Effect.repeat({ until: () => calls.length > before }))
      if (force)
        hostState.connections = [
          {
            sessionID: closing.id,
            hostID: "self",
            pid: process.pid,
            url: "http://127.0.0.1:1",
            headers: {},
            directory: temp.path,
            version: "test",
            background: true,
          },
        ]
      if (force) yield* view.update({ sessionID: closing.id, removed: true })
      if (!force) yield* sessions.closeRuntime(closing.id, { force })
      expect((yield* sessions.active).has(closing.id)).toBe(false)
      expect((yield* sessions.active).has(session.id)).toBe(true)
      if (force) {
        expect(hostState.retained).toEqual([false])
        expect(hostState.stopped).toEqual([])
        hostState.connections = []
      }
    }
    yield* Deferred.succeed(release, undefined)
    yield* sessions.wait(session.id)
    expect((yield* view.status(session.id)).status).toBe("completed")
    expect(calls).toHaveLength(3)
    yield* view.update({ sessionID: session.id, title: "renamed", pinned: true })
    expect((yield* view.status(session.id)).pinned).toBe(true)
    expect((yield* view.status(session.id)).title).toBe("renamed")
    expect((yield* sessions.get(session.id)).metadata?.keepMe).toBe(123)
    const before = (yield* sessions.messages({ sessionID: session.id })).length
    expect(yield* view.list()).toHaveLength(1)
    expect((yield* view.list())[0]?.status).toBe("completed")
    expect((yield* view.list())[0]?.preview).toBe("ACTUAL_FINISHED")
    expect((yield* view.peek(session.id)).info.status).toBe("completed")
    expect((yield* view.peek(session.id)).text).toBe("ACTUAL_FINISHED")
    yield* view.update({ sessionID: session.id, removed: true })
    expect(yield* view.list()).toHaveLength(0)
    expect((yield* sessions.messages({ sessionID: session.id })).length).toBe(before)
    expect(before).toBeGreaterThan(1)
    const child = yield* sessions.create({ parentID: session.id, location: session.location })
    expect((yield* view.status(child.id).pipe(Effect.flip)).message).toContain("independent")
    const workflow = yield* sessions.create({ location: session.location, metadata: { dynamicWorkflow: {} } })
    expect((yield* view.status(workflow.id).pipe(Effect.flip)).message).toContain("independent")
    yield* sessions.create({
      parentID: session.id,
      location: { directory: AbsolutePath.make(path.join(temp.path, "removed-worktree")) },
    })
    expect((yield* view.status(session.id)).status).toBe("completed")
    yield* events.publish(SessionEvent.Compaction.Ended, {
      sessionID: session.id,
      messageID: SessionMessage.ID.create(),
      timestamp: yield* DateTime.now,
      reason: "manual",
      text: "COPIED_COMPACTION_SUMMARY",
      recent: "RECENT_CONTEXT",
    })
    const history = yield* sessions.messages({ sessionID: session.id, order: "asc" })
    const copy = yield* SessionCopy.copy(
      { source: yield* sessions.get(session.id), id: SessionSchema.ID.create() },
      sessions,
    )
    const copied = yield* sessions.messages({ sessionID: copy.id, order: "asc" })
    expect(copy.parentID).toBeUndefined()
    expect(copy.tokens.input).toBe(0)
    expect(copied).toHaveLength(history.length)
    expect(copied.map((message) => message.id).some((id) => history.some((message) => message.id === id))).toBe(false)
    expect(copied.find((message) => message.type === "compaction")?.summary).toBe("COPIED_COMPACTION_SUMMARY")
    expect((yield* sessions.active).has(copy.id)).toBe(false)
    yield* events.publish(SessionEvent.Synthetic, {
      sessionID: session.id,
      messageID: SessionMessage.ID.create(),
      timestamp: yield* DateTime.now,
      text: "ORIGINAL_ONLY_LATE_RESULT",
    })
    yield* SessionCopy.copy({ source: yield* sessions.get(session.id), id: copy.id }, sessions)
    expect(yield* sessions.messages({ sessionID: copy.id })).toHaveLength(copied.length)
    yield* sessions.prompt({ sessionID: copy.id, prompt: { text: "Continue the independent conversation" } })
    yield* sessions.wait(copy.id)
    expect(calls).toHaveLength(4)
    expect(calls.at(-1)).toContain("COPIED_COMPACTION_SUMMARY")
    expect(calls.at(-1)).not.toContain("ORIGINAL_ONLY_LATE_RESULT")
    for (const outcome of ["completed", "failed", "interrupted", "new-input", "copied"] as const) {
      const offline = yield* sessions.create({
        location: session.location,
        metadata: {
          agentView: { background: true, sourceDirectory: temp.path, createdAt: 12, pinned: false },
        },
      })
      const messageID = SessionMessage.ID.create()
      yield* events.publish(SessionEvent.Step.Started, {
        sessionID: offline.id,
        assistantMessageID: messageID,
        agent: "build",
        model: { providerID: ProviderV2.ID.make("controlled"), id: ModelV2.ID.make("agent-view-test") },
        timestamp: yield* DateTime.now,
      })
      if (outcome === "failed")
        yield* events.publish(SessionEvent.Step.Failed, {
          sessionID: offline.id,
          assistantMessageID: messageID,
          error: { type: "unknown", message: "PERSISTED_PROVIDER_FAILURE" },
          timestamp: yield* DateTime.now,
        })
      if (outcome !== "failed" && outcome !== "interrupted")
        yield* events.publish(SessionEvent.Step.Ended, {
          sessionID: offline.id,
          assistantMessageID: messageID,
          finish: "stop",
          cost: 0,
          tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
          timestamp: yield* DateTime.now,
        })
      if (outcome === "new-input")
        yield* sessions.prompt({ sessionID: offline.id, resume: false, prompt: { text: "Not yet executed" } })
      const target =
        outcome === "copied"
          ? yield* SessionCopy.copy(
              {
                source: offline,
                id: SessionSchema.ID.create(),
                metadata: { agentView: { background: true, sourceDirectory: temp.path, createdAt: 12, pinned: false } },
              },
              sessions,
            )
          : offline
      const expected =
        outcome === "interrupted" || outcome === "new-input" ? "stopped" : outcome === "copied" ? "idle" : outcome
      expect((yield* view.peek(target.id)).info.status).toBe(expected)
      expect((yield* view.list()).find((item) => item.sessionID === target.id)?.status).toBe(expected)
      expect((yield* view.peek(target.id)).info.connected).toBe(false)
      if (outcome === "failed") expect((yield* view.peek(target.id)).info.error).toBe("PERSISTED_PROVIDER_FAILURE")
    }
    expect(calls).toHaveLength(4)
    const remote = yield* sessions.create({
      location: session.location,
      metadata: {
        agentView: { background: true, sourceDirectory: temp.path, createdAt: 12, pinned: false },
      },
    })
    hostState.connections = [
      {
        sessionID: remote.id,
        hostID: "remote",
        pid: process.pid + 1,
        url: "http://127.0.0.1:1",
        headers: {},
        directory: temp.path,
        version: "test",
        background: true,
      },
    ]
    hostState.failStop = true
    expect((yield* view.update({ sessionID: remote.id, removed: true }).pipe(Effect.flip)).message).toBe(
      "HOST_STOP_FAILED",
    )
    expect((yield* sessions.get(remote.id)).metadata?.agentView).not.toHaveProperty("removed", true)
    hostState.failStop = false
    yield* view.update({ sessionID: remote.id, removed: true })
    expect(hostState.stopped).toEqual([remote.id, remote.id])
    expect((yield* sessions.get(remote.id)).metadata?.agentView).toHaveProperty("removed", true)
    expect(
      (yield* view
        .reply({ sessionID: remote.id, messageID: SessionMessage.ID.create(), text: "Do not revive" })
        .pipe(Effect.flip)).message,
    ).toContain("removed")
    expect(calls).toHaveLength(4)
    const database = yield* Database.Service
    const received: Array<{ sessionID: SessionSchema.ID; messageID: SessionMessage.ID }> = []
    const server = yield* Effect.acquireRelease(
      Effect.sync(() =>
        Bun.serve({
          hostname: "127.0.0.1",
          port: 0,
          fetch: async (request) => {
            const url = new URL(request.url)
            const target = SessionSchema.ID.make(url.pathname.split("/")[3]!)
            if (url.pathname.endsWith("/runtime/open")) {
              await Effect.runPromise(sessions.openRuntime(target))
              return new Response(null, { status: 204 })
            }
            const body = Schema.decodeUnknownSync(Schema.Struct({ id: SessionMessage.ID, prompt: Prompt }))(
              await request.json(),
            )
            await Effect.runPromise(
              sessions.prompt({ id: body.id, sessionID: target, prompt: body.prompt, resume: false }),
            )
            received.push({ sessionID: target, messageID: body.id })
            return new Response(null, { status: 204 })
          },
        }),
      ),
      (server) =>
        Effect.promise(async () => {
          await server.stop(true)
        }),
    )
    hostState.url = server.url.origin
    const dispatch = {
      directory: temp.path,
      prompt: "DISPATCH_INTERACTIVE",
      agent: AgentV2.ID.make("build"),
      sessionID: SessionSchema.ID.create(),
      messageID: SessionMessage.ID.create(),
    }
    const dispatched = yield* view.dispatch(dispatch)
    const admission = yield* SessionInput.find(database.db, dispatch.messageID)
    expect(admission?.sessionID).toBe(dispatch.sessionID)
    expect((yield* view.dispatch(dispatch)).sessionID).toBe(dispatched.sessionID)
    expect(received).toHaveLength(1)
    expect(yield* SessionInput.find(database.db, dispatch.messageID)).toEqual(admission)
    expect((yield* view.dispatch({ ...dispatch, prompt: "CHANGED_REQUEST" }).pipe(Effect.flip)).message)
      .toContain("different request")
    expect(received).toHaveLength(1)
    yield* view.reply({
      sessionID: dispatched.sessionID,
      messageID: SessionMessage.ID.create(),
      text: "REPLY_INTERACTIVE",
    })
    yield* view.fork({ sessionID: copy.id, prompt: "FORK_INTERACTIVE" })
    expect(received).toHaveLength(3)
    for (const input of received) {
      expect((yield* sessions.get(input.sessionID)).metadata?.interactive).toBe(true)
      expect((yield* SessionInput.find(database.db, input.messageID))?.prompt.execution?.interactive).toBe(true)
    }
    expect(calls).toHaveLength(4)
    const unavailable = yield* sessions.create({
      location: session.location,
      agent: AgentV2.ID.make("build"),
      model: { providerID: ProviderV2.ID.make("controlled"), id: ModelV2.ID.make("unavailable") },
      metadata: {
        agentView: { background: true, sourceDirectory: temp.path, createdAt: 12, pinned: false },
      },
    })
    yield* sessions.prompt({ sessionID: unavailable.id, prompt: { text: "FAIL_BEFORE_PROVIDER" } })
    yield* sessions.wait(unavailable.id).pipe(Effect.ignore)
    expect((yield* view.status(unavailable.id)).status).toBe("failed")
    expect((yield* view.status(unavailable.id)).error).toContain("unavailable")
    expect((yield* view.peek(unavailable.id)).info.status).toBe("failed")
    expect((yield* view.list()).find((item) => item.sessionID === unavailable.id)?.status).toBe("failed")
    expect(calls).toHaveLength(4)
    yield* sessions.prompt({
      sessionID: unavailable.id,
      resume: false,
      prompt: { text: "NEW_INPUT_CLEARS_THE_OLD_ERROR" },
    })
    expect((yield* view.status(unavailable.id)).error).toBeUndefined()
    yield* sessions.switchModel({
      sessionID: unavailable.id,
      model: { providerID: ProviderV2.ID.make("controlled"), id: ModelV2.ID.make("agent-view-test") },
    })
    yield* sessions.resume(unavailable.id)
    yield* sessions.wait(unavailable.id)
    expect((yield* view.status(unavailable.id)).status).toBe("completed")
    expect((yield* view.status(unavailable.id)).error).toBeUndefined()
    expect(calls).toHaveLength(5)
    const previews = yield* sessions.create({
      location: session.location,
      metadata: { agentView: { background: true, sourceDirectory: temp.path, createdAt: 12, pinned: false } },
    })
    expect((yield* view.peek(previews.id)).text).toBe("")
    for (const kind of ["text", "tool", "reasoning", "streaming", "whitespace", "unicode-whitespace", "new-text"] as const) {
      const assistantMessageID = SessionMessage.ID.create()
      yield* events.publish(SessionEvent.Step.Started, {
        sessionID: previews.id, assistantMessageID, agent: "build",
        model: { providerID: ProviderV2.ID.make("controlled"), id: ModelV2.ID.make("agent-view-test") },
        timestamp: yield* DateTime.now,
      })
      if (kind === "tool") {
        yield* events.publish(SessionEvent.Tool.Input.Started, {
          sessionID: previews.id, assistantMessageID, callID: "preview-tool", name: "Bash", timestamp: yield* DateTime.now,
        })
        yield* events.publish(SessionEvent.Tool.Called, {
          sessionID: previews.id, assistantMessageID, callID: "preview-tool", tool: "Bash", input: { command: "git status" },
          provider: { executed: false }, timestamp: yield* DateTime.now,
        })
      }
      if (kind === "reasoning") {
        yield* events.publish(SessionEvent.Reasoning.Started, {
          sessionID: previews.id, assistantMessageID, reasoningID: kind, timestamp: yield* DateTime.now,
        })
        yield* events.publish(SessionEvent.Reasoning.Ended, {
          sessionID: previews.id, assistantMessageID, reasoningID: kind, text: "PRIVATE_REASONING", timestamp: yield* DateTime.now,
        })
      }
      if (kind !== "tool" && kind !== "reasoning") {
        yield* events.publish(SessionEvent.Text.Started, {
          sessionID: previews.id, assistantMessageID, textID: kind, timestamp: yield* DateTime.now,
        })
        if (kind !== "streaming") yield* events.publish(SessionEvent.Text.Ended, {
          sessionID: previews.id, assistantMessageID, textID: kind,
          text: kind === "whitespace" ? " \t\r\n" : kind === "unicode-whitespace" ? "\u3000\u00a0" : kind === "new-text" ? "NEW_REAL_REPLY" : "PREVIOUS_REAL_REPLY",
          timestamp: yield* DateTime.now,
        })
      }
      const expected = kind === "new-text" ? "NEW_REAL_REPLY" : "PREVIOUS_REAL_REPLY"
      expect((yield* view.peek(previews.id)).text).toBe(expected)
      expect((yield* view.list()).find(item => item.sessionID === previews.id)?.preview).toBe(expected)
    }
  }).pipe(
    Effect.provide(
      AppNodeBuilder.build(
        LayerNode.group([
          AgentView.node,
          SessionV2.node,
          LocationServiceMap.node,
          Database.node,
          EventV2.node,
          SessionStore.node,
          Git.node,
        ]),
        [
          [Global.node, Global.layerWith({ config, data: path.join(temp.path, "data") })],
          [
            AgentHost.node,
            Layer.succeed(
              AgentHost.Service,
              AgentHost.Service.of({
                list: () => Effect.sync(() => hostState.connections),
                ensure: (input) =>
                  Effect.suspend(() =>
                    hostState.url
                      ? Effect.succeed({
                          ...input,
                          url: hostState.url,
                          hostID: "http-test",
                          pid: process.pid,
                          headers: {},
                          version: "test",
                          background: true,
                        })
                      : Effect.die("Status and history must not start an execution host"),
                  ),
                retain: (_id, background) =>
                  Effect.sync(() => {
                    hostState.retained.push(background)
                  }),
                stop: (id) =>
                  Effect.suspend(() => {
                    hostState.stopped.push(id)
                    return hostState.failStop
                      ? Effect.fail(new AgentHost.Error({ message: "HOST_STOP_FAILED" }))
                      : Effect.void
                  }),
              }),
            ),
          ],
          [
            LayerNodePlatform.llmClient,
            Layer.succeed(
              LLMClient.Service,
              LLMClient.Service.of({
                prepare: () => Effect.die("Controlled provider"),
                generate: () => Effect.succeed(LLMResponse.fromEvents(final)!),
                stream: (request) =>
                  Stream.unwrap(
                    Effect.gen(function* () {
                      calls.push(JSON.stringify(request.messages))
                      yield* Deferred.succeed(started, undefined)
                      yield* Deferred.await(release)
                      return Stream.fromIterable(final)
                    }),
                  ),
              }),
            ),
          ],
          [
            SessionRunnerModel.node,
            SessionRunnerModel.layerWith(
              (session) =>
                session.model?.id === "unavailable"
                  ? Effect.fail(
                      new SessionRunnerModel.ModelUnavailableError({
                        providerID: ProviderV2.ID.make("controlled"),
                        modelID: ModelV2.ID.make("unavailable"),
                      }),
                    )
                  : Effect.succeed(model),
              undefined,
              () => [],
            ),
          ],
          [SessionExecution.node, SessionExecutionLocal.node],
          [Snapshot.node, Snapshot.noopLayer],
          [SystemContextBuiltIns.node, Layer.empty],
        ],
      ),
    ),
    Effect.scoped,
    Effect.timeout("45 seconds"),
    Effect.runPromise,
  )
}, 60_000)

test("Agent View keeps running Bash, Monitor, and ordinary jobs scoped to the root and its descendants", async () => {
  await using temp = await tmpdir()
  const config = path.join(temp.path, "config")
  await mkdir(config)
  await Bun.write(
    path.join(config, "stodex.json"),
    JSON.stringify({ autoMemoryEnabled: false, autoDreamEnabled: false }),
  )
  await Effect.gen(function* () {
    const sessions = yield* SessionV2.Service
    const events = yield* EventV2.Service
    const view = yield* AgentView.Service
    const jobs = yield* BackgroundJob.Service
    const database = yield* Database.Service
    const root = yield* sessions.create({
      location: { directory: AbsolutePath.make(temp.path) },
      metadata: {
        agentView: { background: true, sourceDirectory: temp.path, createdAt: 12, pinned: false },
      },
    })
    const child = yield* sessions.create({ location: root.location, parentID: root.id })
    const descendant = yield* sessions.create({ location: root.location, parentID: child.id })
    const unrelated = yield* sessions.create({ location: root.location })
    const assistantMessageID = SessionMessage.ID.create()
    yield* events.publish(SessionEvent.Step.Started, {
      sessionID: root.id,
      assistantMessageID,
      agent: "build",
      model: { providerID: ProviderV2.ID.make("controlled"), id: ModelV2.ID.make("agent-view-test") },
      timestamp: yield* DateTime.now,
    })
    yield* events.publish(SessionEvent.Step.Ended, {
      sessionID: root.id,
      assistantMessageID,
      finish: "stop",
      cost: 0,
      tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
      timestamp: yield* DateTime.now,
    })
    expect((yield* sessions.active).size).toBe(0)
    expect((yield* view.status(root.id)).status).toBe("completed")
    const unrelatedJobs = yield* Effect.forEach(
      [
        { type: "bash", metadata: { sessionID: unrelated.id } },
        { type: "monitor", metadata: { sessionID: unrelated.id } },
        { type: "agent", metadata: { sessionId: unrelated.id, parentSessionId: unrelated.id } },
      ],
      (input) => jobs.start({ ...input, run: Effect.never }),
    )
    expect((yield* view.status(root.id)).status).toBe("completed")
    for (const input of [
      { type: "bash", metadata: { sessionID: root.id } },
      { type: "monitor", metadata: { sessionID: root.id } },
      { type: "bash", metadata: { sessionID: descendant.id } },
      { type: "monitor", metadata: { sessionID: descendant.id } },
      { type: "agent", metadata: { sessionId: descendant.id } },
      { type: "agent", metadata: { sessionId: SessionSchema.ID.create(), parentSessionId: root.id } },
    ]) {
      const release = yield* Deferred.make<void>()
      const job = yield* jobs.start({ ...input, run: Deferred.await(release).pipe(Effect.as("finished")) })
      expect((yield* jobs.get(job.id))?.status).toBe("running")
      expect((yield* sessions.active).size).toBe(0)
      expect((yield* view.status(root.id)).status).toBe("working")
      yield* Deferred.succeed(release, undefined)
      expect(yield* jobs.wait({ id: job.id })).toMatchObject({ info: { status: "completed" }, timedOut: false })
      expect((yield* view.status(root.id)).status).toBe("completed")
    }
    const stopping = yield* jobs.start({
      type: "agent",
      metadata: { parentSessionId: root.id, sessionId: descendant.id },
      run: Effect.never,
    })
    expect((yield* view.status(root.id)).status).toBe("working")
    yield* view.stop(root.id)
    expect((yield* jobs.get(stopping.id))?.status).toBe("cancelled")
    expect((yield* view.status(root.id)).status).toBe("stopped")
    expect(unrelatedJobs).toHaveLength(3)
    for (const team of [false, true]) {
      const target = yield* sessions.create({
        location: root.location,
        agent: AgentV2.ID.make("build"),
        metadata: { agentView: { background: true, sourceDirectory: temp.path, createdAt: 12, pinned: false } },
      })
      if (team) yield* sessions.openRuntime(target.id)
      const pending = yield* sessions.prompt({
        sessionID: target.id,
        prompt: { text: "STOP_BEFORE_PROMOTION", execution: { interactive: true } },
        resume: false,
      })
      const programmatic = yield* sessions.prompt({
        sessionID: target.id,
        prompt: { text: "KEEP_PROGRAMMATIC_INPUT", execution: { interactive: false } },
        resume: false,
      })
      const entered = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      const lateID = SessionMessage.ID.create()
      const command = yield* jobs.start({
        type: "agent-view-command",
        metadata: { sessionID: target.id, sessionId: target.id, agentViewCommand: true },
        run: Effect.gen(function* () {
          yield* Deferred.succeed(entered, undefined)
          yield* Deferred.await(release)
          yield* sessions.prompt({
            sessionID: target.id,
            id: lateID,
            prompt: { text: "ADMITTED_DURING_STOP", execution: { interactive: true } },
            resume: false,
          })
          return "admitted"
        }).pipe(Effect.uninterruptible),
      })
      const otherCommand = yield* jobs.start({
        type: "agent-view-command",
        metadata: { sessionID: unrelated.id, sessionId: unrelated.id, agentViewCommand: true },
        run: Effect.never,
      })
      yield* Deferred.await(entered)
      expect((yield* view.status(target.id)).status).toBe("working")
      const stop = yield* view.stop(target.id).pipe(Effect.forkChild)
      yield* Effect.gen(function* () {
        while ((yield* jobs.get(command.id))?.status !== "cancelled") yield* Effect.sleep("5 millis")
      }).pipe(Effect.timeout("5 seconds"))
      yield* Deferred.succeed(release, undefined)
      yield* Fiber.join(stop)
      expect((yield* jobs.get(command.id))?.status).toBe("cancelled")
      expect((yield* sessions.get(target.id)).metadata?.interactive).toBe(false)
      expect((yield* sessions.get(target.id)).metadata?.agentViewCommandEpoch).toBe(1)
      expect((yield* SessionInput.find(database.db, pending.id))?.cancelledSeq).toBeDefined()
      expect((yield* SessionInput.find(database.db, lateID))?.cancelledSeq).toBeDefined()
      expect((yield* SessionInput.find(database.db, programmatic.id))?.cancelledSeq).toBeUndefined()
      expect((yield* view.status(target.id)).status).toBe("stopped")
      expect((yield* jobs.get(otherCommand.id))?.status).toBe("running")
      yield* sessions.openRuntime(target.id)
      expect((yield* sessions.get(target.id)).metadata?.agentViewCommandEpoch).toBe(1)
      expect((yield* SessionInput.find(database.db, pending.id))?.cancelledSeq).toBeDefined()
      yield* jobs.cancel(otherCommand.id)
    }
    for (const job of unrelatedJobs) {
      expect((yield* jobs.get(job.id))?.status).toBe("running")
      yield* jobs.cancel(job.id)
    }
    expect((yield* view.status(root.id)).status).toBe("stopped")
  }).pipe(
    Effect.provide(
      AppNodeBuilder.build(
        LayerNode.group([AgentView.node, SessionV2.node, EventV2.node, BackgroundJob.node, Database.node]),
        [
          [Global.node, Global.layerWith({ config, data: path.join(temp.path, "data") })],
          [
            AgentHost.node,
            Layer.succeed(
              AgentHost.Service,
              AgentHost.Service.of({
                ensure: () => Effect.die("unused"),
                list: () => Effect.succeed([]),
                retain: () => Effect.die("unused"),
                stop: () => Effect.die("unused"),
              }),
            ),
          ],
          [SessionExecution.node, SessionExecutionLocal.node],
          [Snapshot.node, Snapshot.noopLayer],
          [SystemContextBuiltIns.node, Layer.empty],
        ],
      ),
    ),
    Effect.scoped,
    Effect.timeout("20 seconds"),
    Effect.runPromise,
  )
}, 30_000)
