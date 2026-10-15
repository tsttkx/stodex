import { expect } from "bun:test"
import { Cause, Deferred, Effect, Exit } from "effect"
import { LayerNode } from "@stodex-ai/core/effect/layer-node"
import { Database } from "@stodex-ai/core/database/database"
import { SessionProjector } from "@stodex-ai/core/session/projector"
import { LocationServiceMap, locationServiceMapLayer } from "@stodex-ai/core/location-services"
import { ModelV2 } from "@stodex-ai/core/model"
import { ProviderV2 } from "@stodex-ai/core/provider"
import { Agent } from "@/agent/agent"
import { BackgroundJob } from "@/background/job"
import { Config } from "@/config/config"
import { RuntimeFlags } from "@/effect/runtime-flags"
import { EventV2Bridge } from "@/event-v2-bridge"
import { Session } from "@/session/session"
import type { SessionPrompt } from "@/session/prompt"
import { MessageID } from "@/session/schema"
import { SessionStatus } from "@/session/status"
import { TaskTool, type TaskPromptOps } from "@/tool/task"
import { Truncate } from "@/tool/truncate"
import {
  attachCoordinatorExecution,
  bindCoordinatorSession,
  coordinatorSessionScope,
  createCoordinatorExecution,
  resolveCoordinatorExecution,
  setCoordinatorSessionScope,
} from "@/tool/coordinator-state"
import { TestInstance } from "../fixture/fixture"
import { testEffect } from "../lib/effect"

const it = testEffect(
  LayerNode.compile(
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
  ),
)

const fixture = Effect.fn("StaticTaskResumeTest.fixture")(function* () {
  const instance = yield* TestInstance
  const sessions = yield* Session.Service
  const jobs = yield* BackgroundJob.Service
  const root = yield* sessions.create({ title: "Workflow owner" })
  const other = yield* sessions.create({ title: "Unrelated owner" })
  const execution = createCoordinatorExecution({
    project_directory: instance.directory,
    session_id: root.id,
    mode: "ensure",
    start_paused: true,
  })
  const started = yield* Deferred.make<SessionPrompt.PromptInput>()
  const promptOps: TaskPromptOps = {
    cancel: () => Effect.void,
    resolvePromptParts: (text) => Effect.succeed([{ type: "text", text }]),
    prompt: (input) => Deferred.succeed(started, input).pipe(Effect.andThen(Effect.never)),
  }
  const tool = yield* TaskTool
  const definition = yield* tool.init()
  return {
    instance,
    sessions,
    jobs,
    root,
    other,
    execution,
    started,
    call: (role: string, taskID: string, caller = root.id) =>
      definition.execute(
        {
          description: "Resume existing Static Workflow task",
          prompt: "Continue with the preserved task history",
          subagent_type: role,
          task_id: taskID,
          background: true,
        },
        {
          sessionID: caller,
          messageID: MessageID.ascending(),
          agent: caller === root.id ? "general" : "coordinator",
          abort: new AbortController().signal,
          messages: [],
          metadata: () => Effect.void,
          ask: () => Effect.void,
          extra: {
            promptOps,
            coordinatorModel: { providerID: ProviderV2.ID.make("test"), modelID: ModelV2.ID.make("test-model") },
          },
        },
      ),
  }
})

for (const role of ["intake", "architect", "scheduler", "worker", "reviewer"]) {
  it.instance(
    `${role} cannot adopt another conversation's ordinary task_id`,
    () =>
      Effect.gen(function* () {
        const test = yield* fixture()
        const child = yield* test.sessions.create({
          parentID: test.other.id,
          agent: "general",
          title: "Unrelated child",
        })
        const before = yield* test.sessions.get(child.id)
        const result = yield* test.call(role, child.id).pipe(Effect.exit)
        expect(Exit.isFailure(result)).toBe(true)
        if (Exit.isFailure(result)) expect(Cause.pretty(result.cause)).toContain("bound to this execution")
        expect(yield* test.sessions.get(child.id)).toEqual(before)
        expect(resolveCoordinatorExecution(test.instance.directory, child.id)).toBeNull()
        expect(coordinatorSessionScope(test.instance.directory, child.id)).toBeNull()
        expect(yield* test.jobs.get(child.id)).toBeUndefined()
        expect(yield* test.sessions.children(test.root.id)).toEqual([])
      }),
    {},
    30_000,
  )
}

for (const scenario of ["missing", "unbound", "not-a-child", "wrong-role", "other-execution", "conflicting-metadata"]) {
  it.instance(
    `Static task resume rejects ${scenario} before changing session state`,
    () =>
      Effect.gen(function* () {
        const test = yield* fixture()
        const execution =
          scenario === "other-execution"
            ? createCoordinatorExecution({
                project_directory: test.instance.directory,
                session_id: test.other.id,
                mode: "ensure",
                start_paused: true,
              })
            : test.execution
        const child =
          scenario === "missing"
            ? undefined
            : yield* test.sessions.create({
                parentID: scenario === "not-a-child" ? undefined : test.root.id,
                agent: scenario === "wrong-role" ? "architect" : "intake",
                ...(scenario === "conflicting-metadata"
                  ? { metadata: { staticWorkflow: { executionID: "exe_other", role: "intake" } } }
                  : {}),
              })
        if (child && scenario !== "unbound") {
          bindCoordinatorSession(execution, child.id)
          setCoordinatorSessionScope({
            execution,
            session_id: child.id,
            role: scenario === "wrong-role" ? "architect" : "intake",
          })
        }
        const before = child ? yield* test.sessions.get(child.id) : undefined
        const scope = child ? coordinatorSessionScope(test.instance.directory, child.id) : null
        const result = yield* test.call("intake", child?.id ?? "ses_missing").pipe(Effect.exit)
        expect(Exit.isFailure(result)).toBe(true)
        if (child) {
          if (!before) throw new Error("Expected a saved child session")
          expect(yield* test.sessions.get(child.id)).toEqual(before)
          expect(coordinatorSessionScope(test.instance.directory, child.id)).toEqual(scope)
          expect(yield* test.jobs.get(child.id)).toBeUndefined()
        }
        expect(yield* test.sessions.children(test.root.id)).toHaveLength(child && scenario !== "not-a-child" ? 1 : 0)
      }),
    {},
    30_000,
  )
}

it.instance(
  "a planning controller cannot resume a task outside its descendants",
  () =>
    Effect.gen(function* () {
      const test = yield* fixture()
      const controller = yield* test.sessions.create({ parentID: test.root.id, agent: "coordinator" })
      bindCoordinatorSession(test.execution, controller.id)
      setCoordinatorSessionScope({ execution: test.execution, session_id: controller.id, role: "coordinator" })
      const child = yield* test.sessions.create({ parentID: test.other.id, agent: "intake" })
      bindCoordinatorSession(test.execution, child.id)
      setCoordinatorSessionScope({ execution: test.execution, session_id: child.id, role: "intake" })
      const result = yield* test.call("intake", child.id, controller.id).pipe(Effect.exit)
      expect(Exit.isFailure(result)).toBe(true)
      if (Exit.isFailure(result)) expect(Cause.pretty(result.cause)).toContain("cannot resume")
      expect((yield* test.sessions.get(child.id)).parentID).toBe(test.other.id)
      expect(yield* test.jobs.get(child.id)).toBeUndefined()
    }),
  {},
  30_000,
)

for (const identity of ["scope", "binding", "metadata", "restored-controller"]) {
  it.instance(
    `Static task resume retains valid ${identity} history`,
    () =>
      Effect.gen(function* () {
        const test = yield* fixture()
        const controller = yield* test.sessions.create({ parentID: test.root.id, agent: "coordinator" })
        bindCoordinatorSession(test.execution, controller.id)
        setCoordinatorSessionScope({ execution: test.execution, session_id: controller.id, role: "coordinator" })
        const child = yield* test.sessions.create({
          parentID: controller.id,
          agent: identity === "scope" ? undefined : "intake",
          metadata:
            identity === "metadata"
              ? {
                  preserved: true,
                  staticWorkflow: { executionID: test.execution.id, role: "intake", hostSessionID: test.root.id },
                }
              : { preserved: true },
        })
        if (identity !== "metadata") bindCoordinatorSession(test.execution, child.id)
        if (identity === "scope")
          setCoordinatorSessionScope({ execution: test.execution, session_id: child.id, role: "intake" })
        const message = yield* test.sessions.updateMessage({
          id: MessageID.ascending(),
          role: "user",
          sessionID: child.id,
          agent: "intake",
          model: { providerID: ProviderV2.ID.make("test"), modelID: ModelV2.ID.make("test-model") },
          time: { created: Date.now() },
        })
        if (identity === "restored-controller")
          attachCoordinatorExecution(test.instance.directory, test.other.id, test.execution.id)
        const resumed = yield* test.call(
          "intake",
          child.id,
          identity === "restored-controller" ? test.other.id : controller.id,
        )
        const prompt = yield* Deferred.await(test.started)
        expect(resumed.metadata.sessionId).toBe(child.id)
        expect(prompt.sessionID).toBe(child.id)
        expect(prompt.agent).toBe("intake")
        expect((yield* test.sessions.get(child.id)).parentID).toBe(controller.id)
        expect((yield* test.sessions.get(child.id)).metadata?.preserved).toBe(true)
        expect(
          (yield* test.sessions.messages({ sessionID: child.id })).some((item) => item.info.id === message.id),
        ).toBe(true)
        expect(resolveCoordinatorExecution(test.instance.directory, child.id)?.id).toBe(test.execution.id)
        expect(coordinatorSessionScope(test.instance.directory, child.id)?.role).toBe("intake")
        expect(yield* test.sessions.children(controller.id)).toHaveLength(1)
        yield* test.jobs.cancel(child.id)
      }),
    {},
    30_000,
  )
}
