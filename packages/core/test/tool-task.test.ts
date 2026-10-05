import { describe, expect, test } from "bun:test"
import { Deferred, Effect, Layer, Schema } from "effect"
import { AgentV2 } from "@opencode-ai/core/agent"
import { Catalog } from "@opencode-ai/core/catalog"
import { AppNodeBuilder } from "@opencode-ai/core/effect/app-node-builder"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { BackgroundJob } from "@opencode-ai/core/background-job"
import { FSUtil } from "@opencode-ai/core/fs-util"
import { Global } from "@opencode-ai/core/global"
import { Hook } from "@opencode-ai/core/hook"
import { PermissionV2 } from "@opencode-ai/core/permission"
import { SessionV2 } from "@opencode-ai/core/session"
import { TaskStore } from "@opencode-ai/core/task-store"
import { ToolRegistry } from "@opencode-ai/core/tool/registry"
import { ToolOutputStore } from "@opencode-ai/core/tool-output-store"
import { TaskNotification } from "../src/session/task-notification"
import { TaskTool } from "../src/tool/task"
import { TaskOutputTool } from "../src/tool/task-output"
import { TaskStopTool } from "../src/tool/task-stop"
import { TaskCreateTool } from "../src/tool/task-create"
import { TaskGetTool } from "../src/tool/task-get"
import { TaskListTool } from "../src/tool/task-list"
import { TaskUpdateTool } from "../src/tool/task-update"
import { ListMcpResourcesTool } from "../src/tool/mcp-resources"
import { NotebookEditTool } from "../src/tool/notebook-edit"
import { tmpdir } from "./fixture/tmpdir"
import { toolIdentity, settleTool } from "./lib/tool"

const sessionID = SessionV2.ID.make("ses_task_tool_test")

const taskPermissions: PermissionV2.AssertInput[] = []
const permission = Layer.succeed(
  PermissionV2.Service,
  PermissionV2.Service.of({
    taskAuthorization: () =>
      Effect.succeed({ snapshot: "test-task-permission", current: () => Effect.succeed("test-task-permission") }),
    assert: (input) => Effect.sync(() => taskPermissions.push(input)),
    ask: () => Effect.die("unused"),
    reply: () => Effect.die("unused"),
    get: () => Effect.die("unused"),
    forSession: () => Effect.die("unused"),
    list: () => Effect.die("unused"),
  }),
)

describe("Claude Task tools", () => {
  test("accepts Claude Agent/Task input fields", async () => {
    const input = await Effect.runPromise(
      Schema.decodeUnknownEffect(TaskTool.Input)({
        prompt: "Find the parser entry point",
        description: "Locate parser",
        name: "parser-worker",
        subagent_type: "explore",
        run_in_background: true,
      }),
    )
    expect(input.subagent_type).toBe("explore")
    expect(input.run_in_background).toBe(true)
    expect(input.name).toBe("parser-worker")
  })

  test("keeps TaskOutput blocking controls explicit", async () => {
    const input = await Effect.runPromise(
      Schema.decodeUnknownEffect(TaskOutputTool.Input)({ task_id: "job_1", block: true, timeout: 1000 }),
    )
    expect(input).toEqual({ task_id: "job_1", block: true, timeout: 1000 })
  })

  test("resolves an exact available agent before dispatch and requests the matching permission", async () => {
    taskPermissions.length = 0
    const layer = AppNodeBuilder.build(LayerNode.group([AgentV2.node, ToolRegistry.node, TaskTool.node]), [
      [Catalog.node, Layer.empty],
      [PermissionV2.node, permission],
      [ToolOutputStore.node, ToolOutputStore.nodeWithoutConfig],
    ])
    await Effect.runPromise(
      Effect.gen(function* () {
        const agents = yield* AgentV2.Service
        yield* agents.transform((draft) =>
          draft.update(AgentV2.ID.make("general"), (agent) => {
            agent.mode = "subagent"
          }),
        )
        const registry = yield* ToolRegistry.Service
        const spawned: string[] = []
        const spawnAgent = (input: { readonly agent?: AgentV2.ID }) =>
          Effect.sync(() => {
            spawned.push(input.agent ?? "")
            return {
              status: "completed" as const,
              taskID: "ses_child",
              agentId: "ses_child",
              prompt: "Inspect parser",
              content: [{ type: "text" as const, text: "done" }],
              totalToolUseCount: 0,
              totalDurationMs: 1,
              totalTokens: 1,
              usage: {
                input_tokens: 1,
                output_tokens: 0,
                cache_creation_input_tokens: null,
                cache_read_input_tokens: null,
                server_tool_use: null,
                service_tier: null,
                cache_creation: null,
              },
              output: "done",
            }
          })
        const unknown = yield* settleTool(registry, {
          sessionID,
          ...toolIdentity,
          spawnAgent,
          call: {
            type: "tool-call",
            id: "call-task-unknown-agent",
            name: "Task",
            input: { description: "Inspect parser", prompt: "Inspect parser", subagent_type: "missing" },
          },
        })
        expect(unknown.result).toEqual({
          type: "error",
          value: "Agent type 'missing' not found. Available agents: general",
        })
        expect(spawned).toEqual([])
        expect(taskPermissions).toEqual([])

        const completed = yield* settleTool(registry, {
          sessionID,
          ...toolIdentity,
          spawnAgent,
          call: {
            type: "tool-call",
            id: "call-task-general-agent",
            name: "Task",
            input: { description: "Inspect parser", prompt: "Inspect parser", subagent_type: "general" },
          },
        })
        expect(completed.output?.structured).toMatchObject({ status: "completed", agentId: "ses_child" })
        expect(spawned).toEqual(["general"])
        expect(taskPermissions).toEqual([
          expect.objectContaining({ action: "task", resources: ["general"], save: ["*"] }),
        ])
      }).pipe(Effect.scoped, Effect.provide(layer)),
    )
  })

  test("returns agent identity and automatic background delivery guidance and forwards the durable source", async () => {
    taskPermissions.length = 0
    const layer = AppNodeBuilder.build(LayerNode.group([AgentV2.node, ToolRegistry.node, TaskTool.node]), [
      [Catalog.node, Layer.empty],
      [PermissionV2.node, permission],
      [ToolOutputStore.node, ToolOutputStore.nodeWithoutConfig],
    ])
    await Effect.runPromise(
      Effect.gen(function* () {
        const agents = yield* AgentV2.Service
        yield* agents.transform((draft) =>
          draft.update(AgentV2.ID.make("general"), (agent) => {
            agent.mode = "subagent"
          }),
        )
        const registry = yield* ToolRegistry.Service
        const calls: Array<{ readonly toolCallID?: string; readonly sourceAgent?: AgentV2.ID }> = []
        const launched = yield* settleTool(registry, {
          sessionID,
          ...toolIdentity,
          spawnAgent: (input) =>
            Effect.sync(() => {
              calls.push(input)
              return {
                status: "async_launched" as const,
                ordinary: true as const,
                taskID: "ses_child",
                agentId: "ses_child",
                description: "Inspect parser",
                prompt: "Inspect the parser",
                outputFile: "task:ses_child",
                canReadOutputFile: false,
              }
            }),
          call: {
            type: "tool-call",
            id: "call-task-background",
            name: "Task",
            input: {
              description: "Inspect parser",
              prompt: "Inspect the parser",
              subagent_type: "general",
              run_in_background: true,
              name: "parser-review",
            },
          },
        })

        expect(calls).toEqual([
          expect.objectContaining({
            toolCallID: "call-task-background",
            assistantMessageID: toolIdentity.assistantMessageID,
            sourceAgent: toolIdentity.agent,
            authorization: expect.objectContaining({ snapshot: "test-task-permission" }),
          }),
        ])
        expect(launched.result).toEqual({
          type: "text",
          value: expect.stringContaining("agentId: ses_child"),
        })
        expect(launched.output?.structured).toMatchObject({ taskID: "ses_child", agentId: "ses_child" })
        if (launched.result.type === "text") {
          expect(launched.result.value).toContain("Continue with other work or respond to the user instead")
          expect(launched.result.value).toContain("You will be notified automatically when it completes")
          expect(launched.result.value).toContain("Do not duplicate this agent's work")
          expect(launched.result.value).toContain("SendMessage with to: 'ses_child'")
          expect(launched.result.value).not.toContain("TaskOutput")
          expect(launched.result.value).not.toContain("block=true")
          expect(launched.result.value).not.toContain("end your response")
        }
      }).pipe(Effect.scoped, Effect.provide(layer)),
    )
  })

  test("renders Claude's durable local Agent completion envelope", () => {
    expect(
      TaskNotification.render({
        taskID: "ses_child",
        toolUseID: "call-task-background",
        outputFile: "task:ses_child",
        status: "completed",
        summary: 'Agent "Inspect parser" completed',
        result: "Found the parser",
        usage: { totalTokens: 80, toolUses: 2, durationMs: 120 },
      }),
    ).toBe(
      "<task-notification>\n" +
        "<task-id>ses_child</task-id>\n" +
        "<tool-use-id>call-task-background</tool-use-id>\n" +
        "<output-file>task:ses_child</output-file>\n" +
        "<status>completed</status>\n" +
        '<summary>Agent "Inspect parser" completed</summary>\n' +
        "<result>Found the parser</result>\n" +
        "<usage><total_tokens>80</total_tokens><tool_uses>2</tool_uses><duration_ms>120</duration_ms></usage>\n" +
        "</task-notification>",
    )
  })

  test("returns Claude TaskOutput retrieval states and model-visible results without interrupting normal timeouts", async () => {
    const layer = AppNodeBuilder.build(LayerNode.group([BackgroundJob.node, ToolRegistry.node, TaskOutputTool.node]), [
      [ToolOutputStore.node, ToolOutputStore.nodeWithoutConfig],
    ])
    await Effect.runPromise(
      Effect.gen(function* () {
        const jobs = yield* BackgroundJob.Service
        const registry = yield* ToolRegistry.Service
        const done = yield* Deferred.make<void>()
        yield* jobs.start({
          id: "ses_task_output_child",
          type: "task",
          title: "Inspect parser",
          metadata: { parentSessionId: sessionID, prompt: "Inspect the parser", background: true },
          run: Deferred.await(done).pipe(Effect.as("Found the parser")),
        })

        const nonBlocking = yield* settleTool(registry, {
          sessionID,
          ...toolIdentity,
          call: {
            type: "tool-call",
            id: "call-task-output-poll",
            name: "TaskOutput",
            input: { task_id: "ses_task_output_child", block: false },
          },
        })
        expect(nonBlocking.output?.structured).toMatchObject({
          retrieval_status: "not_ready",
          task: { task_id: "ses_task_output_child", status: "running" },
        })
        expect(nonBlocking.result).toEqual({
          type: "text",
          value: expect.stringContaining("<retrieval_status>not_ready</retrieval_status>"),
        })

        const progress: Array<Record<string, unknown>> = []
        const timedOut = yield* settleTool(registry, {
          sessionID,
          ...toolIdentity,
          onProgress: (update) => Effect.sync(() => progress.push(update.structured)),
          call: {
            type: "tool-call",
            id: "call-task-output-timeout",
            name: "TaskOutput",
            input: { task_id: "ses_task_output_child", block: true, timeout: 1 },
          },
        })
        expect(timedOut.output?.structured).toMatchObject({ retrieval_status: "timeout" })
        expect(progress).toEqual([
          {
            type: "waiting_for_task",
            taskDescription: "Inspect parser",
            taskType: "local_agent",
          },
        ])

        yield* Deferred.succeed(done, undefined)
        yield* jobs.wait({ id: "ses_task_output_child", timeout: 1_000 })
        const completed = yield* settleTool(registry, {
          sessionID,
          ...toolIdentity,
          call: {
            type: "tool-call",
            id: "call-task-output-completed",
            name: "TaskOutput",
            input: { task_id: "ses_task_output_child", block: true, timeout: 1_000 },
          },
        })
        expect(completed.output?.structured).toMatchObject({
          retrieval_status: "success",
          task: {
            task_id: "ses_task_output_child",
            task_type: "local_agent",
            result: "Found the parser",
          },
        })
        expect(completed.result).toEqual({
          type: "text",
          value: expect.stringContaining("<output>\nFound the parser\n</output>"),
        })
        expect((yield* jobs.get("ses_task_output_child"))?.metadata?.retrieved).toBe(true)
      }).pipe(Effect.provide(layer)),
    )
  })

  test("Static coordinator TaskOutput yields instead of blocking its parent", async () => {
    const layer = AppNodeBuilder.build(LayerNode.group([BackgroundJob.node, ToolRegistry.node, TaskOutputTool.node]), [
      [ToolOutputStore.node, ToolOutputStore.nodeWithoutConfig],
    ])
    await Effect.runPromise(Effect.gen(function* () {
      const jobs = yield* BackgroundJob.Service
      const registry = yield* ToolRegistry.Service
      const done = yield* Deferred.make<void>()
      const job = yield* jobs.start({ type: "task", title: "Static planning",
        metadata: { parentSessionId: sessionID, coordinator_manages_planning: true, background: true },
        run: Deferred.await(done).pipe(Effect.as("Planning finished")),
      })
      const progress: unknown[] = []
      const result = yield* settleTool(registry, { sessionID, ...toolIdentity,
        onProgress: update => Effect.sync(() => progress.push(update)),
        call: { type: "tool-call", id: "read-static", name: "TaskOutput", input: { task_id: job.id, block: true, timeout: 600000 } },
      }).pipe(Effect.timeout("2 seconds"))
      expect(result.output?.structured).toMatchObject({ retrieval_status: "not_ready", metadata: { sessionResponseBoundary: true }, task: { status: "running" } })
      expect(result.output?.structured).not.toHaveProperty("metadata.sessionTurnBoundary")
      expect(progress).toEqual([])
      expect((yield* jobs.get(job.id))?.status).toBe("running")
      yield* Deferred.succeed(done, undefined)
      yield* jobs.wait({ id: job.id })
      const completed = yield* settleTool(registry, { sessionID, ...toolIdentity,
        call: { type: "tool-call", id: "read-static-completed", name: "TaskOutput", input: { task_id: job.id, block: true } },
      })
      expect(completed.output?.structured).toMatchObject({ retrieval_status: "success", task: { result: "Planning finished" } })
      expect(completed.output?.structured).not.toHaveProperty("metadata")
    }).pipe(Effect.provide(layer)))
  })

  test("Monitor TaskOutput retains shell status and TaskStop returns the actual script", async () => {
    const layer = AppNodeBuilder.build(
      LayerNode.group([BackgroundJob.node, ToolRegistry.node, TaskOutputTool.node, TaskStopTool.node]),
      [[ToolOutputStore.node, ToolOutputStore.nodeWithoutConfig]],
    )
    await Effect.runPromise(
      Effect.gen(function* () {
        const jobs = yield* BackgroundJob.Service
        const registry = yield* ToolRegistry.Service
        const command = "printf started; sleep 10"
        const active = yield* jobs.start({ type: "monitor", metadata: { sessionID, command }, run: Effect.never })
        const stopped = yield* settleTool(registry, {
          sessionID,
          ...toolIdentity,
          call: { type: "tool-call", id: "stop-monitor", name: "TaskStop", input: { task_id: active.id } },
        })
        expect(stopped.output?.structured).toMatchObject({ stopped: true, command })
        expect(stopped.result).toEqual({ type: "text", value: `Stopped task ${active.id}.\nCommand: ${command}` })
        const failed = yield* jobs.start({
          type: "monitor",
          metadata: { sessionID },
          run: Effect.succeed({ output: "started\nintentional failure", exitCode: 2, failed: true }),
        })
        const output = yield* settleTool(registry, {
          sessionID,
          ...toolIdentity,
          call: {
            type: "tool-call",
            id: "monitor-output",
            name: "TaskOutput",
            input: { task_id: failed.id, block: true },
          },
        })
        expect(output.output?.structured).toMatchObject({
          retrieval_status: "success",
          task: { task_type: "local_bash", status: "failed", exitCode: 2, output: "started\nintentional failure" },
        })
      }).pipe(Effect.provide(layer), Effect.scoped),
    )
  })

  test("TaskOutput returns completed work even when its notification fails", async () => {
    const layer = AppNodeBuilder.build(LayerNode.group([BackgroundJob.node, ToolRegistry.node, TaskOutputTool.node]), [
      [ToolOutputStore.node, ToolOutputStore.nodeWithoutConfig],
    ])
    await Effect.runPromise(
      Effect.gen(function* () {
        const jobs = yield* BackgroundJob.Service
        const registry = yield* ToolRegistry.Service
        const state = { runs: 0, saves: 0, fail: true }
        const job = yield* jobs.start({
          type: "task",
          metadata: { parentSessionId: sessionID },
          run: Effect.sync(() => {
            state.runs++
            return "chosen result"
          }),
          settlement: {
            persist: () =>
              Effect.suspend(() => {
                state.saves++
                return state.fail ? Effect.fail(new Error("injected save failure")) : Effect.void
              }),
          },
        })
        yield* jobs.wait({ id: job.id })
        yield* Effect.gen(function* () {
          while ((yield* jobs.get(job.id))?.settlement?.state !== "failed") yield* Effect.yieldNow
        }).pipe(Effect.timeout("5 seconds"))
        const poll = yield* settleTool(registry, {
          sessionID,
          ...toolIdentity,
          call: {
            type: "tool-call",
            id: "poll-failed-settlement",
            name: "TaskOutput",
            input: { task_id: job.id, block: false },
          },
        })
        expect(poll.output?.structured).toMatchObject({
          retrieval_status: "success",
          task: { status: "completed", result: "chosen result", error: expect.stringContaining("injected save failure") },
        })
        expect(state.saves).toBe(1)
        const blocked = yield* settleTool(registry, {
          sessionID,
          ...toolIdentity,
          call: {
            type: "tool-call",
            id: "retry-failed-settlement",
            name: "TaskOutput",
            input: { task_id: job.id, block: true },
          },
        })
        expect(blocked.output?.structured).toMatchObject({ retrieval_status: "success", task: { status: "completed" } })
        expect(state.saves).toBe(1)
        expect((yield* jobs.get(job.id))?.metadata?.retrieved).toBe(true)
        state.fail = false
        yield* jobs.retrySettlement(job.id)
        const recovered = yield* settleTool(registry, {
          sessionID,
          ...toolIdentity,
          call: {
            type: "tool-call",
            id: "recover-settlement",
            name: "TaskOutput",
            input: { task_id: job.id, block: true },
          },
        })
        expect(recovered.output?.structured).toMatchObject({
          retrieval_status: "success",
          task: { status: "completed", result: "chosen result" },
        })
        expect(state).toEqual({ runs: 1, saves: 2, fail: false })
      }).pipe(Effect.provide(layer), Effect.scoped),
    )
  })

  test("TaskStop does not claim a stop during pending completion persistence", async () => {
    const layer = AppNodeBuilder.build(
      LayerNode.group([BackgroundJob.node, ToolRegistry.node, TaskOutputTool.node, TaskStopTool.node]),
      [[ToolOutputStore.node, ToolOutputStore.nodeWithoutConfig]],
    )
    await Effect.runPromise(
      Effect.gen(function* () {
        const jobs = yield* BackgroundJob.Service
        const registry = yield* ToolRegistry.Service
        const entered = yield* Deferred.make<void>()
        const release = yield* Deferred.make<void>()
        const job = yield* jobs.start({
          type: "task",
          metadata: { parentSessionId: sessionID },
          run: Effect.succeed("done"),
          settlement: {
            persist: () => Deferred.succeed(entered, undefined).pipe(Effect.andThen(Deferred.await(release))),
          },
        })
        yield* Deferred.await(entered)
        const output = yield* settleTool(registry, {
          sessionID,
          ...toolIdentity,
          call: {
            type: "tool-call",
            id: "output-settling",
            name: "TaskOutput",
            input: { task_id: job.id, block: false },
          },
        })
        expect(output.output?.structured).toMatchObject({ retrieval_status: "success", task: { status: "completed", result: "done" } })
        const stop = yield* settleTool(registry, {
          sessionID,
          ...toolIdentity,
          call: { type: "tool-call", id: "stop-settling", name: "TaskStop", input: { task_id: job.id } },
        })
        expect(stop.output?.structured).toMatchObject({ stopped: false })
        yield* Deferred.succeed(release, undefined)
        expect((yield* jobs.wait({ id: job.id })).info?.status).toBe("completed")
      }).pipe(Effect.provide(layer), Effect.scoped),
    )
  })

  test("TaskStop reports actual cancellation even if its notification fails", async () => {
    const layer = AppNodeBuilder.build(LayerNode.group([BackgroundJob.node, ToolRegistry.node, TaskStopTool.node]), [
      [ToolOutputStore.node, ToolOutputStore.nodeWithoutConfig],
    ])
    await Effect.runPromise(
      Effect.gen(function* () {
        const jobs = yield* BackgroundJob.Service
        const registry = yield* ToolRegistry.Service
        const started = yield* Deferred.make<void>()
        const state = { cleanups: 0, saves: 0, fail: true }
        const job = yield* jobs.start({
          type: "task",
          metadata: { parentSessionId: sessionID },
          run: Deferred.succeed(started, undefined).pipe(Effect.andThen(Effect.never)),
          settlement: {
            cleanup: () =>
              Effect.sync(() => {
                state.cleanups++
              }),
            persist: () =>
              Effect.suspend(() => {
                state.saves++
                return state.fail ? Effect.fail(new Error("stop not saved")) : Effect.void
              }),
          },
        })
        yield* Deferred.await(started)
        const first = yield* settleTool(registry, {
          sessionID,
          ...toolIdentity,
          call: { type: "tool-call", id: "stop-save-failed", name: "TaskStop", input: { task_id: job.id } },
        })
        expect(first.output?.structured).toMatchObject({ stopped: true })
        expect((yield* jobs.get(job.id))?.status).toBe("cancelled")
        yield* Effect.gen(function* () {
          while ((yield* jobs.get(job.id))?.settlement?.state !== "failed") yield* Effect.yieldNow
        }).pipe(Effect.timeout("5 seconds"))
        state.fail = false
        const retry = yield* settleTool(registry, {
          sessionID,
          ...toolIdentity,
          call: { type: "tool-call", id: "stop-save-retry", name: "TaskStop", input: { task_id: job.id } },
        })
        expect(retry.output?.structured).toMatchObject({ stopped: false })
        yield* jobs.retrySettlement(job.id)
        expect(state).toEqual({ cleanups: 1, saves: 2, fail: false })
      }).pipe(Effect.provide(layer), Effect.scoped),
    )
  })

  test("fails closed when TaskOutput or TaskStop cannot prove task ownership", async () => {
    const layer = AppNodeBuilder.build(
      LayerNode.group([BackgroundJob.node, ToolRegistry.node, TaskOutputTool.node, TaskStopTool.node]),
      [[ToolOutputStore.node, ToolOutputStore.nodeWithoutConfig]],
    )
    await Effect.runPromise(
      Effect.gen(function* () {
        const jobs = yield* BackgroundJob.Service
        const registry = yield* ToolRegistry.Service
        const never = yield* Deferred.make<void>()
        yield* jobs.start({
          id: "ownerless-task",
          type: "task",
          run: Deferred.await(never).pipe(Effect.as("done")),
        })
        yield* jobs.start({
          id: "other-task",
          type: "task",
          metadata: { parentSessionId: "ses_other" },
          run: Effect.never,
        })

        for (const taskID of ["ownerless-task", "other-task"]) {
          const output = yield* settleTool(registry, {
            sessionID,
            ...toolIdentity,
            call: {
              type: "tool-call",
              id: `call-output-${taskID}`,
              name: "TaskOutput",
              input: { task_id: taskID, block: false },
            },
          })
          expect(output.result).toEqual({ type: "error", value: `Unknown task: ${taskID}` })

          const stopped = yield* settleTool(registry, {
            sessionID,
            ...toolIdentity,
            call: {
              type: "tool-call",
              id: `call-stop-${taskID}`,
              name: "TaskStop",
              input: { task_id: taskID },
            },
          })
          expect(stopped.result).toEqual({ type: "error", value: `Unknown task: ${taskID}` })
          expect(stopped.output).toBeUndefined()
          expect((yield* jobs.get(taskID))?.status).toBe("running")
        }
      }).pipe(Effect.provide(layer)),
    )
  })

  test("matches Claude AgentTool completion and background output contracts", async () => {
    const completed = await Effect.runPromise(
      Schema.decodeUnknownEffect(TaskTool.Output)({
        status: "completed",
        taskID: "ses_child",
        agentId: "ses_child",
        prompt: "Inspect the parser",
        content: [{ type: "text", text: "Found the parser" }],
        totalToolUseCount: 2,
        totalDurationMs: 120,
        totalTokens: 80,
        usage: {
          input_tokens: 40,
          output_tokens: 40,
          cache_creation_input_tokens: null,
          cache_read_input_tokens: null,
          server_tool_use: null,
          service_tier: null,
          cache_creation: null,
        },
        output: "Found the parser",
      }),
    )
    expect(completed.status).toBe("completed")

    const background = await Effect.runPromise(
      Schema.decodeUnknownEffect(TaskTool.Output)({
        status: "async_launched",
        taskID: "job_1",
        agentId: "job_1",
        description: "Inspect parser",
        prompt: "Inspect the parser",
        outputFile: "task:job_1",
      }),
    )
    expect(background.status).toBe("async_launched")
  })

  test("keeps Claude task CRUD schemas and deleted/metadata controls", async () => {
    const create = await Effect.runPromise(
      Schema.decodeUnknownEffect(TaskCreateTool.Input)({
        subject: "Fix",
        description: "Fix it",
        metadata: { owner: "me" },
      }),
    )
    expect(create.metadata?.owner).toBe("me")
    const update = await Effect.runPromise(
      Schema.decodeUnknownEffect(TaskUpdateTool.Input)({
        taskId: "1",
        status: "deleted",
        addBlocks: ["2"],
        metadata: { owner: null },
      }),
    )
    expect(update.status).toBe("deleted")
    expect(update.metadata?.owner).toBeNull()
    expect(await Effect.runPromise(Schema.decodeUnknownEffect(TaskGetTool.Input)({ taskId: "1" }))).toEqual({
      taskId: "1",
    })
    expect(await Effect.runPromise(Schema.decodeUnknownEffect(TaskListTool.Input)({}))).toEqual({})
  })

  test("keeps MCP resource list filter schema available", async () => {
    const input = await Effect.runPromise(
      Schema.decodeUnknownEffect(ListMcpResourcesTool.listInput)({ server: "docs" }),
    )
    expect(input.server).toBe("docs")
  })

  test("keeps Claude notebook edit modes and required insert type", async () => {
    const input = await Effect.runPromise(
      Schema.decodeUnknownEffect(NotebookEditTool.Input)({
        notebook_path: "demo.ipynb",
        new_source: "x",
        edit_mode: "insert",
        cell_type: "code",
      }),
    )
    expect(input.edit_mode).toBe("insert")
    expect(input.cell_type).toBe("code")
  })

  test("does not report duplicate dependency edges as updated", async () => {
    await using tmp = await tmpdir()
    const layer = AppNodeBuilder.build(
      LayerNode.group([ToolRegistry.node, ToolRegistry.toolsNode, TaskStore.node, TaskUpdateTool.node]),
      [
        [Global.node, Global.layerWith({ data: tmp.path })],
        [ToolOutputStore.node, ToolOutputStore.nodeWithoutConfig],
        [
          Hook.node,
          Layer.succeed(
            Hook.Service,
            Hook.Service.of({
              hasStop: false,
              preToolUse: () => Effect.die("unused"),
              postToolUse: () => Effect.die("unused"),
              postToolUseFailure: () => Effect.die("unused"),
              permissionDenied: () => Effect.die("unused"),
              permissionRequest: () => Effect.die("unused"),
              userPromptSubmit: () => Effect.die("unused"),
              stop: () => Effect.die("unused"),
              preCompact: () => Effect.die("unused"),
              postCompact: () => Effect.die("unused"),
              sessionStart: () => Effect.die("unused"),
              taskCreated: () => Effect.succeed({ executions: [], blockingErrors: [] }),
              taskCompleted: () => Effect.succeed({ executions: [], blockingErrors: [] }),
              addSession: () => Effect.die("unused"),
              removeSession: () => Effect.die("unused"),
              clearSession: () => Effect.die("unused"),
              register: () => Effect.die("unused"),
              unregister: () => Effect.die("unused"),
              addFunction: () => Effect.die("unused"),
              removeFunction: () => Effect.die("unused"),
            }),
          ),
        ],
      ],
    )
    await Effect.runPromise(
      Effect.gen(function* () {
        const registry = yield* ToolRegistry.Service
        const tasks = yield* TaskStore.Service
        const first = yield* tasks.create({
          listID: sessionID,
          subject: "First",
          description: "first",
          status: "pending",
          blocks: [],
          blockedBy: [],
        })
        const second = yield* tasks.create({
          listID: sessionID,
          subject: "Second",
          description: "second",
          status: "pending",
          blocks: [],
          blockedBy: [],
        })
        yield* tasks.block({ listID: sessionID, from: first.id, to: second.id })
        const settled = yield* settleTool(registry, {
          sessionID,
          ...toolIdentity,
          call: {
            type: "tool-call",
            id: "call-task-update",
            name: "TaskUpdate",
            input: { taskId: first.id, addBlocks: [second.id] },
          },
        })
        expect(settled.result).toEqual({ type: "text", value: expect.stringContaining("Task #1 updated") })
        expect(settled.output?.structured).toMatchObject({ updatedFields: [] })
      }).pipe(Effect.provide(layer)),
    )
  })

  test("deletes a newly created task when TaskCreated is blocked", async () => {
    await using tmp = await tmpdir()
    const layer = AppNodeBuilder.build(
      LayerNode.group([ToolRegistry.node, ToolRegistry.toolsNode, TaskStore.node, TaskCreateTool.node]),
      [
        [Global.node, Global.layerWith({ data: tmp.path })],
        [ToolOutputStore.node, ToolOutputStore.nodeWithoutConfig],
        [
          Hook.node,
          Layer.succeed(
            Hook.Service,
            Hook.Service.of({
              hasStop: false,
              preToolUse: () => Effect.die("unused"),
              postToolUse: () => Effect.die("unused"),
              postToolUseFailure: () => Effect.die("unused"),
              permissionDenied: () => Effect.die("unused"),
              permissionRequest: () => Effect.die("unused"),
              userPromptSubmit: () => Effect.die("unused"),
              stop: () => Effect.die("unused"),
              preCompact: () => Effect.die("unused"),
              postCompact: () => Effect.die("unused"),
              sessionStart: () => Effect.die("unused"),
              taskCreated: () => Effect.succeed({ executions: [], blockingErrors: ["must include tests"] }),
              taskCompleted: () => Effect.succeed({ executions: [], blockingErrors: [] }),
              addSession: () => Effect.die("unused"),
              removeSession: () => Effect.die("unused"),
              clearSession: () => Effect.die("unused"),
              register: () => Effect.die("unused"),
              unregister: () => Effect.die("unused"),
              addFunction: () => Effect.die("unused"),
              removeFunction: () => Effect.die("unused"),
            }),
          ),
        ],
      ],
    )
    await Effect.runPromise(
      Effect.gen(function* () {
        const registry = yield* ToolRegistry.Service
        const tasks = yield* TaskStore.Service
        const settled = yield* settleTool(registry, {
          sessionID,
          ...toolIdentity,
          call: {
            type: "tool-call",
            id: "call-task-create-blocked",
            name: "TaskCreate",
            input: { subject: "Blocked", description: "Needs tests" },
          },
        })
        expect(settled.result).toEqual({ type: "error", value: "TaskCreated hook feedback:\nmust include tests" })
        expect(yield* tasks.list(TaskStore.listID(sessionID))).toEqual([])
      }).pipe(Effect.provide(layer)),
    )
  })

  test("keeps a task pending when TaskCompleted is blocked", async () => {
    await using tmp = await tmpdir()
    const layer = AppNodeBuilder.build(
      LayerNode.group([ToolRegistry.node, ToolRegistry.toolsNode, TaskStore.node, TaskUpdateTool.node]),
      [
        [Global.node, Global.layerWith({ data: tmp.path })],
        [ToolOutputStore.node, ToolOutputStore.nodeWithoutConfig],
        [
          Hook.node,
          Layer.succeed(
            Hook.Service,
            Hook.Service.of({
              hasStop: false,
              preToolUse: () => Effect.die("unused"),
              postToolUse: () => Effect.die("unused"),
              postToolUseFailure: () => Effect.die("unused"),
              permissionDenied: () => Effect.die("unused"),
              permissionRequest: () => Effect.die("unused"),
              userPromptSubmit: () => Effect.die("unused"),
              stop: () => Effect.die("unused"),
              preCompact: () => Effect.die("unused"),
              postCompact: () => Effect.die("unused"),
              sessionStart: () => Effect.die("unused"),
              taskCreated: () => Effect.succeed({ executions: [], blockingErrors: [] }),
              taskCompleted: () => Effect.succeed({ executions: [], blockingErrors: ["finish checks first"] }),
              addSession: () => Effect.die("unused"),
              removeSession: () => Effect.die("unused"),
              clearSession: () => Effect.die("unused"),
              register: () => Effect.die("unused"),
              unregister: () => Effect.die("unused"),
              addFunction: () => Effect.die("unused"),
              removeFunction: () => Effect.die("unused"),
            }),
          ),
        ],
      ],
    )
    await Effect.runPromise(
      Effect.gen(function* () {
        const registry = yield* ToolRegistry.Service
        const tasks = yield* TaskStore.Service
        const task = yield* tasks.create({
          listID: sessionID,
          subject: "Pending",
          description: "Run checks",
          status: "pending",
          blocks: [],
          blockedBy: [],
        })
        const settled = yield* settleTool(registry, {
          sessionID,
          ...toolIdentity,
          call: {
            type: "tool-call",
            id: "call-task-update-blocked",
            name: "TaskUpdate",
            input: { taskId: task.id, status: "completed" },
          },
        })
        expect(settled.output?.structured).toMatchObject({
          success: false,
          error: "TaskCompleted hook feedback:\nfinish checks first",
        })
        expect((yield* tasks.get({ listID: sessionID, taskID: task.id }))?.status).toBe("pending")
      }).pipe(Effect.provide(layer)),
    )
  })
})
