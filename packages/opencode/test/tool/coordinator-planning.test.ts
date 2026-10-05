import { describe, expect } from "bun:test"
import { Cause, Deferred, Effect, Exit, Fiber } from "effect"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { LocationServiceMap, locationServiceMapLayer } from "@opencode-ai/core/location-services"
import { Database } from "@opencode-ai/core/database/database"
import { ModelV2 } from "@opencode-ai/core/model"
import { ProviderV2 } from "@opencode-ai/core/provider"
import { SessionV1 } from "@opencode-ai/core/v1/session"
import { SessionProjector } from "@opencode-ai/core/session/projector"
import { Agent } from "@/agent/agent"
import { BackgroundJob } from "@/background/job"
import { Config } from "@/config/config"
import { RuntimeFlags } from "@/effect/runtime-flags"
import { EventV2Bridge } from "@/event-v2-bridge"
import { Session } from "@/session/session"
import type { SessionPrompt } from "@/session/prompt"
import { MessageID, PartID, SessionID } from "@/session/schema"
import { SessionStatus } from "@/session/status"
import { CoordinatorPlanningTool } from "@/tool/coordinator-planning"
import { CoordinatorControlTool } from "@/tool/coordinator-control"
import { Truncate } from "@/tool/truncate"
import type { TaskPromptOps } from "@/tool/task"
import {
  bindCoordinatorSession,
  cancelCoordinatorExecution,
  createCoordinatorExecution,
  getCoordinatorExecution,
  listCoordinatorOutbox,
  publishTaskGraph,
  resumeCoordinatorExecution,
  setCoordinatorSessionScope,
} from "@/tool/coordinator-state"
import { TestInstance } from "../fixture/fixture"
import { pollWithTimeout, testEffect } from "../lib/effect"


const it = testEffect(LayerNode.compile(
  LayerNode.group([
    Agent.node,
    BackgroundJob.node,
    Config.node,
    Session.node,
    SessionStatus.node,
    Truncate.node,
    Database.node,
    RuntimeFlags.node,
    SessionProjector.node,
    EventV2Bridge.node,
  ]),
  [
    [RuntimeFlags.node, RuntimeFlags.layer({ experimentalBackgroundSubagents: true })],
    [LocationServiceMap.node, locationServiceMapLayer],
  ],
))

const model = { providerID: ProviderV2.ID.make("test"), modelID: ModelV2.ID.make("test-model") }

function reply(input: SessionPrompt.PromptInput): SessionV1.WithParts {
  const id = MessageID.ascending()
  return {
    info: {
      id,
      role: "assistant",
      parentID: input.messageID ?? MessageID.ascending(),
      sessionID: input.sessionID,
      mode: input.agent ?? "general",
      agent: input.agent ?? "general",
      cost: 0,
      path: { cwd: "/tmp", root: "/tmp" },
      tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
      ...model,
      time: { created: Date.now() },
      finish: "stop",
    },
    parts: [{ id: PartID.ascending(), messageID: id, sessionID: input.sessionID, type: "text", text: "Verified repair result" }],
  }
}

const fixture = Effect.fn("CoordinatorPlanningTest.fixture")(function* (
  gate?: Deferred.Deferred<void>,
  resolution?: { entered: Deferred.Deferred<void>; release: Deferred.Deferred<void> },
) {
  const instance = yield* TestInstance
  const sessions = yield* Session.Service
  const jobs = yield* BackgroundJob.Service
  const root = yield* sessions.create({ title: "Planning test root", agent: "general" })
  const execution = createCoordinatorExecution({
    project_directory: instance.directory, session_id: root.id, mode: "ensure", start_paused: true,
  })
  const controller = yield* sessions.create({
    parentID: root.id,
    title: "Planning test controller",
    agent: "coordinator",
    metadata: {
      preserved: "root metadata",
      staticWorkflow: { executionID: execution.id, hostSessionID: root.id, role: "coordinator", status: "running" },
    },
  })
  bindCoordinatorSession(execution, controller.id)
  setCoordinatorSessionScope({ execution, session_id: controller.id, role: "coordinator" })
  const original = yield* sessions.updateMessage({
    id: MessageID.ascending(), role: "user", sessionID: controller.id, agent: "coordinator", model,
    time: { created: Date.now() },
  })
  yield* sessions.updatePart({
    id: PartID.ascending(), messageID: original.id, sessionID: controller.id, type: "text",
    text: "Prepare the requested report under the approved delivery directory; do not change its scope.",
  })
  const calls: SessionPrompt.PromptInput[] = []
  const permissions: string[][] = []
  const promptOps: TaskPromptOps = {
    cancel: () => Effect.void,
    resolvePromptParts: (text) => Effect.gen(function* () {
      if (resolution) {
        yield* Deferred.succeed(resolution.entered, undefined)
        yield* Deferred.await(resolution.release)
      }
      return [{ type: "text" as const, text }]
    }),
    prompt: (input) => Effect.gen(function* () {
      calls.push(input)
      if (gate && input.sessionID !== controller.id) yield* Deferred.await(gate)
      return reply(input)
    }),
  }
  const tool = yield* CoordinatorPlanningTool
  const definition = yield* tool.init()
  const abort = new AbortController()
  const context = (callID: string) => ({
    sessionID: controller.id,
    messageID: MessageID.ascending(),
    callID,
    agent: "coordinator",
    abort: abort.signal,
    extra: { promptOps, coordinatorModel: model, bypassAgentCheck: true },
    messages: [],
    metadata: () => Effect.void,
    ask: (request: { patterns: readonly string[] }) => Effect.sync(() => { permissions.push([...request.patterns]) }),
  })
  const run = (callID: string, role?: "intake" | "architect") => definition.execute({
    action: "notify_main", kind: "failed", message: "The output path contract needs correction", repair_role: role,
  }, context(callID))
  const notifications = () => listCoordinatorOutbox(execution).filter((entry) => entry.payload.kind === "notify_main")
  const settled = (id: string) => jobs.wait({ id, timeout: 1_000 }).pipe(Effect.tap((result) =>
    Effect.sync(() => { expect(result.info?.status).toBe("completed") }),
  ))
  return { instance, sessions, jobs, root, execution, controller, calls, permissions, abort, context, definition, run, notifications, settled }
})

describe("Static Workflow planning recovery", () => {
  it.instance("really dispatches Intake through Task and wakes only its coordinator on completion", () => Effect.gen(function* () {
    const test = yield* fixture()
    const result = yield* test.run("repair-1")
    expect(result.metadata.status).toBe("recovering")
    expect(result.metadata.recoveryAttempt).toBe(1)
    expect(result.metadata.sessionTurnBoundary).toBe(true)
    expect(result.metadata.sessionId).toBeString()
    yield* test.settled(String(result.metadata.sessionId))
    yield* pollWithTimeout(Effect.sync(() => test.calls.some((input) => input.sessionID === test.controller.id) || undefined), "missing coordinator completion notification")
    const child = yield* test.sessions.get(SessionID.make(String(result.metadata.sessionId)))
    expect(child.agent).toBe("intake")
    expect(child.parentID).toBe(test.controller.id)
    expect(child.metadata?.staticWorkflow).toMatchObject({ executionID: test.execution.id, role: "intake" })
    expect(test.permissions).toEqual([["intake"]])
    expect(test.calls.filter((input) => input.sessionID === child.id).flatMap((input) => input.parts)
      .filter((part) => part.type === "text").map((part) => part.text).join("\n")).toContain("approved delivery directory")
    expect(test.calls.some((input) => input.sessionID === test.root.id)).toBe(false)
    expect(test.notifications()).toHaveLength(0)
    expect((yield* test.sessions.get(test.controller.id)).metadata).toMatchObject({ preserved: "root metadata", staticWorkflow: { status: "running" } })
    expect(getCoordinatorExecution(test.instance.directory, test.execution.id)?.status).toBe("paused")
  }))

  it.instance("deduplicates one call and waits for an active child without burning another attempt", () => Effect.gen(function* () {
    const gate = yield* Deferred.make<void>()
    const test = yield* fixture(gate)
    const first = yield* test.run("repair-1")
    const duplicate = yield* test.run("repair-1")
    const waiting = yield* test.run("repair-2", "architect")
    expect(duplicate.metadata.sessionId).toBe(first.metadata.sessionId)
    expect(waiting.metadata.status).toBe("recovering")
    expect(waiting.metadata.recoveryAttempt).toBe(1)
    expect(yield* test.sessions.children(test.controller.id)).toHaveLength(1)
    expect(test.permissions).toEqual([["intake"]])
    yield* Deferred.succeed(gate, undefined)
    yield* test.settled(String(first.metadata.sessionId))
    const repeatedAfterCompletion = yield* test.run("repair-1")
    expect(repeatedAfterCompletion.metadata.sessionId).toBe(first.metadata.sessionId)
    expect(test.permissions).toHaveLength(1)
    const second = yield* test.run("repair-2", "architect")
    expect(second.metadata.recoveryAttempt).toBe(2)
    yield* test.settled(String(second.metadata.sessionId))
    expect((yield* test.sessions.get(SessionID.make(String(second.metadata.sessionId)))).agent).toBe("architect")
    expect(test.permissions).toEqual([["intake"], ["architect"]])
  }))

  it.instance("reuses the latest matching direct child and stops after two real repair attempts", () => Effect.gen(function* () {
    const test = yield* fixture()
    const otherExecution = yield* test.sessions.create({
      parentID: test.controller.id, agent: "intake", title: "Unrelated execution",
      metadata: { staticWorkflow: { executionID: "unrelated", role: "intake" } },
    })
    const matching = yield* test.sessions.create({
      parentID: test.controller.id, agent: "intake", title: "Existing intake",
      metadata: { staticWorkflow: { executionID: test.execution.id, role: "intake" } },
    })
    bindCoordinatorSession(test.execution, matching.id)
    setCoordinatorSessionScope({ execution: test.execution, session_id: matching.id, role: "intake" })
    const first = yield* test.run("repair-1")
    expect(first.metadata.sessionId).toBe(matching.id)
    yield* test.settled(matching.id)
    const second = yield* test.run("repair-2")
    expect(second.metadata.sessionId).toBe(matching.id)
    yield* test.settled(matching.id)
    const exhausted = yield* test.run("repair-3")
    expect(exhausted.metadata.status).toBe("failed")
    expect(test.notifications()).toHaveLength(1)
    yield* test.run("repair-3")
    expect(test.notifications()).toHaveLength(1)
    expect(test.calls.filter((input) => input.sessionID === matching.id)).toHaveLength(2)
    expect(test.calls.some((input) => input.sessionID === otherExecution.id)).toBe(false)
    expect((yield* test.sessions.get(test.controller.id)).metadata?.staticWorkflow).toMatchObject({ status: "failed" })
  }))

  for (const boundary of ["cancel", "abort", "started"] as const) {
    it.instance(`${boundary} does not dispatch a planning repair`, () => Effect.gen(function* () {
      const test = yield* fixture()
      if (boundary === "cancel") cancelCoordinatorExecution(test.execution)
      if (boundary === "abort") test.abort.abort()
      if (boundary === "started") {
        publishTaskGraph(test.execution, { tasks: [{ id: "task-1", type: "code", title: "Confirmed task", outputs: [] }] }, 0, "user")
        expect(resumeCoordinatorExecution(test.execution).ok).toBe(true)
      }
      const result = yield* test.run("repair-boundary").pipe(Effect.exit)
      if (boundary === "abort") {
        expect(Exit.isFailure(result)).toBe(true)
        if (Exit.isFailure(result)) expect(Cause.hasInterrupts(result.cause)).toBe(true)
      } else {
        expect(Exit.isSuccess(result)).toBe(true)
        if (Exit.isSuccess(result)) expect(result.value.metadata.status).toBe(boundary === "started" ? "failed" : "cancelled")
      }
      expect(yield* test.sessions.children(test.controller.id)).toHaveLength(0)
      expect(test.permissions).toHaveLength(0)
      expect(test.calls).toHaveLength(0)
      if (boundary !== "started") expect(test.notifications()).toHaveLength(0)
    }))
  }

  it.instance("rejects an unauthorized caller and worker repair role before dispatch", () => Effect.gen(function* () {
    const test = yield* fixture()
    const outsider = yield* test.definition.execute({ action: "notify_main", kind: "failed", message: "failure" }, {
      ...test.context("outside"), sessionID: test.root.id, agent: "general",
    }).pipe(Effect.exit)
    expect(Exit.isFailure(outsider)).toBe(true)
    if (Exit.isFailure(outsider)) expect(Cause.pretty(outsider.cause)).toContain("coordinator")
    const role = yield* test.definition.execute({
      action: "notify_main", kind: "failed", message: "failure", repair_role: "worker",
    } as never, test.context("worker")).pipe(Effect.exit)
    expect(Exit.isFailure(role)).toBe(true)
    if (Exit.isFailure(role)) expect(Cause.pretty(role.cause)).toContain("repair_role")
    expect(yield* test.sessions.children(test.controller.id)).toHaveLength(0)
    expect(test.permissions).toHaveLength(0)
  }))

  it.instance("serializes concurrent duplicate calls into one authorized repair", () => Effect.gen(function* () {
    const gate = yield* Deferred.make<void>()
    const test = yield* fixture(gate)
    const results = yield* Effect.all([test.run("same-call"), test.run("same-call")], { concurrency: "unbounded" })
    expect(results[0].metadata.sessionId).toBe(results[1].metadata.sessionId)
    expect(test.permissions).toEqual([["intake"]])
    expect(yield* test.sessions.children(test.controller.id)).toHaveLength(1)
    yield* Deferred.succeed(gate, undefined)
    yield* test.settled(String(results[0].metadata.sessionId))
  }))

  it.instance("a denied Task permission cannot be bypassed by the outer context", () => Effect.gen(function* () {
    const test = yield* fixture()
    const asks: string[][] = []
    const result = yield* test.definition.execute({ action: "notify_main", kind: "failed", message: "Needs repair" }, {
      ...test.context("denied"),
      ask: (request) => Effect.sync(() => { asks.push([...request.patterns]) }).pipe(Effect.andThen(Effect.die("task permission denied"))),
    }).pipe(Effect.exit)
    expect(Exit.isFailure(result)).toBe(true)
    if (Exit.isFailure(result)) expect(Cause.pretty(result.cause)).toContain("task permission denied")
    expect(asks).toEqual([["intake"]])
    expect(yield* test.sessions.children(test.controller.id)).toHaveLength(0)
    expect(test.calls).toHaveLength(0)
    expect(test.notifications()).toHaveLength(0)
    expect((yield* test.sessions.get(test.controller.id)).metadata?.staticWorkflow).not.toHaveProperty("planningRecovery")
  }))

  for (const cancellation of ["HTTP", "control tool"] as const) {
    it.instance(`${cancellation} cancellation during permission waiting prevents later repair dispatch`, () => Effect.gen(function* () {
      const test = yield* fixture()
      const asked = yield* Deferred.make<void>()
      const answer = yield* Deferred.make<void>()
      const repair = yield* test.definition.execute({ action: "notify_main", kind: "failed", message: "Needs repair" }, {
        ...test.context("cancel-during-permission"),
        ask: () => Deferred.succeed(asked, undefined).pipe(Effect.andThen(Deferred.await(answer))),
      }).pipe(Effect.exit, Effect.forkChild)
      yield* Deferred.await(asked)
      const cancelled = cancellation === "HTTP"
        ? Effect.sync(() => { cancelCoordinatorExecution(test.execution) })
        : Effect.gen(function* () {
            const control = yield* CoordinatorControlTool
            const definition = yield* control.init()
            return yield* definition.execute({ action: "cancel_execution" }, test.context("control-cancel"))
          }).pipe(Effect.timeout("1 second"), Effect.asVoid)
      const cancellationResult = yield* cancelled.pipe(Effect.exit)
      yield* Deferred.succeed(answer, undefined)
      const result = yield* Fiber.join(repair)
      expect(Exit.isSuccess(cancellationResult)).toBe(true)
      expect(Exit.isSuccess(result)).toBe(true)
      if (Exit.isSuccess(result)) expect(result.value.metadata.status).toBe("cancelled")
      expect(getCoordinatorExecution(test.instance.directory, test.execution.id)?.status).toBe("cancelled")
      expect(yield* test.sessions.children(test.controller.id)).toHaveLength(0)
      expect(test.calls).toHaveLength(0)
      expect(test.notifications()).toHaveLength(0)
      expect((yield* test.sessions.get(test.controller.id)).metadata?.staticWorkflow).not.toHaveProperty("planningRecovery")
    }))
  }

  it.instance("cancellation after the background task starts prevents its delayed provider call", () => Effect.gen(function* () {
    const entered = yield* Deferred.make<void>()
    const release = yield* Deferred.make<void>()
    const test = yield* fixture(undefined, { entered, release })
    const result = yield* test.run("queued-repair")
    yield* Deferred.await(entered)
    expect(result.metadata.status).toBe("recovering")
    cancelCoordinatorExecution(test.execution)
    yield* Deferred.succeed(release, undefined)
    const finished = yield* test.jobs.wait({ id: String(result.metadata.sessionId), timeout: 1_000 })
    expect(["error", "cancelled"]).toContain(String(finished.info?.status))
    expect(test.calls.filter((input) => input.sessionID === result.metadata.sessionId)).toHaveLength(0)
    expect(test.calls.some((input) => input.sessionID === test.root.id)).toBe(false)
    expect(getCoordinatorExecution(test.instance.directory, test.execution.id)?.status).toBe("cancelled")
  }))
})
