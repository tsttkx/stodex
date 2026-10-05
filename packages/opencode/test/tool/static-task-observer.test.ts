import { expect } from "bun:test"
import path from "node:path"
import { Deferred, Effect, Fiber, Schema } from "effect"
import { AgentV2 } from "@opencode-ai/core/agent"
import { BackgroundJob } from "@opencode-ai/core/background-job"
import { Database } from "@opencode-ai/core/database/database"
import { AppNodeBuilder } from "@opencode-ai/core/effect/app-node-builder"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { Global } from "@opencode-ai/core/global"
import { AbsolutePath } from "@opencode-ai/core/schema"
import { SessionV2 } from "@opencode-ai/core/session"
import { SessionExecution } from "@opencode-ai/core/session/execution"
import { SessionStore } from "@opencode-ai/core/session/store"
import { SessionMessage } from "@opencode-ai/core/session/message"
import { MessageTable, PartTable } from "@opencode-ai/core/session/sql"
import { SessionV1 } from "@opencode-ai/core/v1/session"
import { Tool } from "@opencode-ai/core/tool/tool"
import { ToolOutputStore } from "@opencode-ai/core/tool-output-store"
import { Service, node } from "@/background/job"
import { InstanceRef } from "@/effect/instance-ref"
import { Project } from "@/project/project"
import { StaticTaskObserver } from "@/tool/static-task-observer"
import { cancelCoordinatorExecution, createCoordinatorExecution, issueTaskDispatch, observeTaskDispatch,
  pauseCoordinatorExecution, readTaskGraph, readTaskRuntime, setTaskBlocked, writeTaskGraph, writeTaskRuntime } from "@/tool/coordinator-state"
import { openCoordinatorDatabase } from "#coordinator-database"
import { testEffect } from "../lib/effect"

const it = testEffect(LayerNode.compile(LayerNode.group([node, Project.node])))

it.instance("Static TaskOutput supplies an owned read-only Workflow progress snapshot without replacing output", () =>
  Effect.gen(function* () {
    const instance = yield* InstanceRef
    if (!instance) return yield* Effect.die("Missing test Instance")
    const legacy = yield* Service
    const project = yield* Project.Service
    yield* Effect.gen(function* () {
      const sessions = yield* SessionV2.Service
      const location = { directory: AbsolutePath.make(instance.directory),
        project: { id: instance.project.id, directory: AbsolutePath.make(instance.worktree) } }
      const root = yield* sessions.create({ location: { directory: location.directory } })
      const unrelated = yield* sessions.create({ location: root.location })
      const execution = createCoordinatorExecution({ project_directory: instance.directory, session_id: root.id,
        mode: "ensure", label: "build-website" })
      const child = yield* sessions.create({ location: root.location, parentID: root.id,
        metadata: { staticWorkflow: { executionID: execution.id, status: "running" } } })
      yield* legacy.start({ id: child.id, type: "task", title: "Original controller title",
        metadata: { parentSessionId: root.id, sessionId: child.id, coordinator_execution: execution.id,
          coordinator_manages_planning: true }, run: Effect.never })
      const tools = yield* StaticTaskObserver.make({ background: legacy, project, location })
      const call = (taskID = child.id, caller = root.id, block = true) => Tool.settle(tools.TaskOutput,
        { type: "tool-call", id: "progress-fixture", name: "TaskOutput", input: { task_id: taskID, block } },
        { sessionID: caller, assistantMessageID: SessionMessage.ID.create(), agent: AgentV2.ID.make("general"),
          toolCallID: "progress-fixture" })
      const persisted = () => {
        const database = openCoordinatorDatabase(path.join(instance.directory, ".stodex/local/coordinator.sqlite"), { readonly: true })
        try {
          return ["coordinator_execution", "coordinator_task_graph", "coordinator_runtime_meta", "coordinator_task_runtime",
            "coordinator_phase_runtime", "coordinator_dispatch", "coordinator_job", "coordinator_outbox", "coordinator_reactor_wake"]
            .map((table) => database.statement(`SELECT * FROM ${table}`).all())
        } finally { database.close() }
      }
      const beforePlanning = persisted()
      const planning = yield* call()
      expect(planning.structured).toMatchObject({ retrieval_status: "not_ready", task: {
        description: "Original controller title", status: "running", output: expect.stringContaining("状态：planning") } })
      expect(planning.content).toContainEqual({ type: "text", text: expect.stringContaining("任务图尚未发布，仍在规划中") })
      expect(JSON.stringify(planning.structured)).not.toContain('"result"')
      expect(persisted()).toEqual(beforePlanning)

      writeTaskGraph(execution, { tasks: [
        { id: "t-001", type: "code", title: "Foundation", outputs: [], status: "completed", phase: 1 },
        { id: "t-002", type: "code", title: "Website", outputs: [], phase: 2 },
        { id: "t-003", type: "code", title: "Brand approval", outputs: [], phase: 2 },
        { id: "t-004", type: "code", title: "Integration", outputs: [], phase: 2 },
      ], phases: [{ id: 1, name: "Foundation" }, { id: 2, name: "Delivery" }] })
      const runtime = readTaskRuntime(execution, readTaskGraph(execution)!)
      issueTaskDispatch(execution.id, "t-002", runtime.tasks["t-002"]!, "worker")
      observeTaskDispatch(runtime.tasks["t-002"]!, "worker-fixture", Date.now())
      setTaskBlocked(runtime.tasks["t-003"]!, "Which logo is approved?", "needs_input")
      setTaskBlocked(runtime.tasks["t-004"]!, "Missing production API credential", "infrastructure")
      writeTaskRuntime(execution, runtime)
      const beforeActive = persisted()
      const active = yield* call()
      expect(active.structured).toMatchObject({ task: { description: "Original controller title",
        output: expect.stringContaining("已完成任务：1/4") } })
      const text = active.content.filter((part) => part.type === "text").map((part) => part.text).join("\n")
      expect(text).toContain("Static Workflow：build-website")
      expect(text).toContain("状态：active")
      expect(text).toContain("当前阶段：Delivery")
      expect(text).toContain("已完成项（仅说明任务验收状态，不据此推断某项测试通过）")
      expect(text).toContain("Foundation（t-001）")
      expect(text).toContain("Website（t-002）：正在生产")
      expect(text).toContain("Brand approval（t-003）：等待用户输入 [needs_input]；原因：Which logo is approved?")
      expect(text).toContain("Integration（t-004）：阻塞 [infrastructure]；原因：Missing production API credential")
      expect(text).not.toContain("25%")
      expect(persisted()).toEqual(beforeActive)
      expect((yield* legacy.get(child.id))?.status).toBe("running")

      const planned = yield* sessions.create({ location: root.location, parentID: root.id,
        metadata: { staticWorkflow: { executionID: execution.id, status: "completed" } } })
      yield* legacy.start({ id: planned.id, type: "task", title: "Finished planning", metadata: {
        parentSessionId: root.id, sessionId: planned.id, coordinator_execution: execution.id },
        run: Effect.succeed("ORIGINAL_PLANNING_RESULT") })
      yield* legacy.wait({ id: planned.id })
      const plannedOutput = yield* call(planned.id)
      const plannedText = JSON.stringify(plannedOutput.structured)
      expect(plannedOutput.structured).toMatchObject({ retrieval_status: "success",
        metadata: { sessionResponseBoundary: true }, task: { description: "Finished planning", status: "completed",
          result: "ORIGINAL_PLANNING_RESULT", output: expect.stringContaining("ORIGINAL_PLANNING_RESULT") } })
      expect(plannedText).toContain("状态：active")
      expect(plannedText).toContain("Website（t-002）：正在生产")
      expect(persisted()).toEqual(beforeActive)

      pauseCoordinatorExecution(execution)
      const beforePaused = persisted()
      const paused = yield* call()
      expect(JSON.stringify(paused.structured)).toContain("状态：paused")
      expect(persisted()).toEqual(beforePaused)
      const saved = yield* sessions.create({ location: root.location, parentID: root.id,
        metadata: { staticWorkflow: { executionID: execution.id, status: "running" } } })
      const savedOutput = yield* call(saved.id, root.id, false)
      const savedText = JSON.stringify(savedOutput.structured)
      expect(savedOutput.structured).toMatchObject({ retrieval_status: "not_ready",
        metadata: { sessionResponseBoundary: true }, task: {
          error: expect.stringContaining("No live execution owner"), output: expect.stringContaining("不能据此断言任务仍在实际运行") } })
      expect(savedText).toContain("已完成任务：1/4")
      expect(yield* legacy.get(saved.id)).toBeUndefined()
      expect(persisted()).toEqual(beforePaused)
      expect((yield* call(child.id, unrelated.id).pipe(Effect.flip)).message).toContain("Unknown task")
      const foreign = createCoordinatorExecution({ project_directory: instance.directory, session_id: unrelated.id,
        mode: "ensure", label: "SECRET-OTHER-WORKFLOW" })
      const forged = yield* sessions.create({ location: root.location, parentID: root.id,
        metadata: { staticWorkflow: { executionID: foreign.id, status: "running" } } })
      yield* legacy.start({ id: forged.id, type: "task", metadata: { parentSessionId: root.id, sessionId: forged.id,
        coordinator_execution: foreign.id, coordinator_manages_planning: true }, run: Effect.never })
      const forbidden = yield* call(forged.id).pipe(Effect.flip)
      expect(forbidden.message).toContain("Unknown task")
      expect(forbidden.message).not.toContain("SECRET")
      const database = openCoordinatorDatabase(path.join(instance.directory, ".stodex/local/coordinator.sqlite"))
      database.statement("UPDATE coordinator_task_graph SET data = ? WHERE execution_id = ?").run("{broken", execution.id)
      database.close()
      expect((yield* call().pipe(Effect.flip)).message).toContain("Static Workflow progress is unavailable")
      const stopped = yield* Tool.settle(tools.TaskStop,
        { type: "tool-call", id: "stop-with-broken-graph", name: "TaskStop", input: { task_id: child.id } },
        { sessionID: root.id, assistantMessageID: SessionMessage.ID.create(), agent: AgentV2.ID.make("general"),
          toolCallID: "stop-with-broken-graph" })
      expect(stopped.structured).toEqual({ task_id: child.id, stopped: true })
    }).pipe(Effect.provide(AppNodeBuilder.build(LayerNode.group([
      SessionV2.node, SessionStore.node, BackgroundJob.node, Database.node, ToolOutputStore.nodeWithoutConfig,
    ]), [[Global.node, Global.layerWith({ config: path.join(instance.directory, "config"), data: path.join(instance.directory, "data") })],
      [SessionExecution.node, SessionExecution.noopLayer]])))
  }), 30_000)

it.instance(
  "Static TaskOutput and TaskStop use the actual legacy owner and preserve ordinary tasks, scope and waits",
  () =>
    Effect.gen(function* () {
      const instance = yield* InstanceRef
      if (!instance) return yield* Effect.die("Missing test Instance")
      const legacy = yield* Service
      const project = yield* Project.Service
      yield* Effect.gen(function* () {
        const sessions = yield* SessionV2.Service
        const core = yield* BackgroundJob.Service
        const location = {
          directory: AbsolutePath.make(instance.directory),
          project: { id: instance.project.id, directory: AbsolutePath.make(instance.worktree) },
        }
        const root = yield* sessions.create({ location: { directory: location.directory } })
        const unrelated = yield* sessions.create({ location: root.location })
        const child = yield* sessions.create({
          location: root.location,
          parentID: root.id,
          metadata: { staticWorkflow: { executionID: "exe_fixture", status: "running" } },
        })
        const grandchild = yield* sessions.create({
          location: root.location,
          parentID: child.id,
          metadata: { staticWorkflow: { executionID: "exe_fixture", status: "running" } },
        })
        const tools = yield* StaticTaskObserver.make({ background: legacy, project, location })
        const call = (
          name: keyof typeof tools,
          taskID: string,
          options: { block?: boolean; timeout?: number } = {},
          caller = root.id,
          progress?: Tool.Context["onProgress"],
        ) =>
          Tool.settle(
            tools[name],
            {
              type: "tool-call",
              id: "observe-fixture",
              name,
              input: { task_id: taskID, ...options },
            },
            {
              sessionID: caller,
              assistantMessageID: SessionMessage.ID.create(),
              agent: AgentV2.ID.make("general"),
              toolCallID: "observe-fixture",
              onProgress: progress,
            },
          )
        const release = yield* Deferred.make<void>()
        const job = yield* legacy.start({
          id: child.id,
          type: "task",
          metadata: { parentSessionId: root.id, sessionId: child.id, coordinator_execution: "exe_fixture" },
          run: Deferred.await(release).pipe(Effect.as("ACTUAL_LEGACY_RESULT")),
        })
        expect(yield* core.get(job.id)).toBeUndefined()
        expect((yield* call("TaskOutput", job.id, { block: false })).structured).toMatchObject({
          retrieval_status: "not_ready",
          task: { status: "running", task_id: job.id },
        })
        expect((yield* call("TaskOutput", job.id, { timeout: 0 })).structured).toMatchObject({
          retrieval_status: "timeout",
          task: { status: "running" },
        })
        for (const name of ["TaskOutput", "TaskStop"] as const) {
          expect((yield* call(name, job.id, { block: false }, unrelated.id).pipe(Effect.flip)).message).toContain(
            "Unknown task",
          )
          expect((yield* call(name, job.id, { block: false }, child.id).pipe(Effect.flip)).message).toContain(
            "Unknown task",
          )
        }
        const waiting = yield* Deferred.make<void>()
        const waiter = yield* call("TaskOutput", job.id, { timeout: 60_000 }, root.id, () =>
          Deferred.succeed(waiting, undefined).pipe(Effect.asVoid),
        ).pipe(Effect.forkScoped)
        yield* Deferred.await(waiting)
        yield* Fiber.interrupt(waiter)
        expect((yield* legacy.get(job.id))?.status).toBe("running")
        yield* Deferred.succeed(release, undefined)
        yield* legacy.wait({ id: job.id })
        expect((yield* call("TaskOutput", job.id)).structured).toMatchObject({
          retrieval_status: "success",
          task: { output: "ACTUAL_LEGACY_RESULT", status: "completed" },
        })
        expect((yield* call("TaskStop", job.id)).structured).toEqual({ task_id: job.id, stopped: false })
        const ordinary = yield* core.start({ type: "bash", metadata: { sessionID: root.id }, run: Effect.never })
        expect((yield* call("TaskOutput", ordinary.id, { block: false })).structured).toMatchObject({
          retrieval_status: "not_ready",
          task: { task_type: "local_bash" },
        })
        expect((yield* call("TaskStop", ordinary.id)).structured).toEqual({ task_id: ordinary.id, stopped: true })
        const nested = yield* legacy.start({
          id: grandchild.id,
          type: "task",
          metadata: { parentSessionId: child.id, sessionId: grandchild.id, coordinator_execution: "exe_fixture" },
          run: Effect.never,
        })
        expect((yield* call("TaskOutput", nested.id, { block: false })).structured).toMatchObject({
          retrieval_status: "not_ready",
        })
        expect((yield* call("TaskStop", nested.id)).structured).toEqual({ task_id: nested.id, stopped: true })
        expect((yield* legacy.get(nested.id))?.cancellationSource).toBe("agent")
        // Losing the in-memory owner never starts or claims saved work.
        yield* legacy.forget(job.id)
        expect((yield* call("TaskOutput", job.id, { block: false })).structured).toMatchObject({
          retrieval_status: "not_ready",
          task: { error: expect.stringContaining("No live execution owner") },
        })
        expect((yield* call("TaskOutput", job.id).pipe(Effect.flip)).message).toContain("does not resume")
        expect((yield* call("TaskStop", job.id).pipe(Effect.flip)).message).toContain("no execution was stopped")
        expect(yield* legacy.get(job.id)).toBeUndefined()
        const archived = yield* sessions.create({
          location: root.location,
          parentID: root.id,
          metadata: { staticWorkflow: { executionID: "exe_fixture", status: "completed" } },
        })
        const database = yield* Database.Service
        const message = Schema.decodeUnknownSync(SessionV1.Assistant)({
          id: "msg_saved_result",
          sessionID: archived.id,
          parentID: "msg_saved_prompt",
          role: "assistant",
          mode: "coordinator",
          agent: "coordinator",
          modelID: "fixture",
          providerID: "fixture",
          path: { cwd: instance.directory, root: instance.directory },
          cost: 0,
          tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
          time: { created: 1, completed: 2 },
          finish: "stop",
        })
        const part = Schema.decodeUnknownSync(SessionV1.TextPart)({
          id: "prt_saved_result",
          messageID: message.id,
          sessionID: archived.id,
          type: "text",
          text: "DURABLE_ORIGINAL_RESULT",
        })
        yield* database.db.insert(MessageTable).values({ id: message.id, session_id: archived.id, data: message })
        yield* database.db
          .insert(PartTable)
          .values({ id: part.id, message_id: message.id, session_id: archived.id, data: part })
        expect((yield* call("TaskOutput", archived.id)).structured).toMatchObject({
          retrieval_status: "success",
          task: { status: "completed", output: "DURABLE_ORIGINAL_RESULT" },
        })
        expect((yield* call("TaskStop", archived.id)).structured).toEqual({ task_id: archived.id, stopped: false })
        expect(yield* legacy.get(archived.id)).toBeUndefined()
        const execution = createCoordinatorExecution({
          project_directory: instance.directory,
          session_id: root.id,
          mode: "ensure",
        })
        const stopped = yield* sessions.create({
          location: root.location,
          parentID: root.id,
          metadata: { staticWorkflow: { executionID: execution.id, status: "running" } },
        })
        cancelCoordinatorExecution(execution)
        expect((yield* call("TaskOutput", stopped.id)).structured).toMatchObject({
          retrieval_status: "success",
          task: { status: "killed" },
        })
        expect((yield* call("TaskStop", stopped.id)).structured).toEqual({ task_id: stopped.id, stopped: false })
        expect(yield* legacy.get(stopped.id)).toBeUndefined()
      }).pipe(
        Effect.provide(
          AppNodeBuilder.build(
            LayerNode.group([
              SessionV2.node,
              SessionStore.node,
              BackgroundJob.node,
              Database.node,
              ToolOutputStore.nodeWithoutConfig,
            ]),
            [
              [
                Global.node,
                Global.layerWith({
                  config: path.join(instance.directory, "config"),
                  data: path.join(instance.directory, "data"),
                }),
              ],
              [SessionExecution.node, SessionExecution.noopLayer],
            ],
          ),
        ),
      )
    }),
  30_000,
)
