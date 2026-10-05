import { expect } from "bun:test"
import { Effect } from "effect"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { Agent } from "@/agent/agent"
import { BackgroundJob } from "@/background/job"
import { MessageID, SessionID } from "@/session/schema"
import { CoordinatorExecutionTool, CoordinatorStatusTool } from "@/tool/coordinator"
import {
  createCoordinatorExecution,
  commitTaskArtifact,
  issueTaskDispatch,
  observeTaskDispatch,
  readTaskRuntime,
  setTaskCancelled,
  setTaskCompleted,
  writeTaskGraph,
  writeTaskRuntime,
} from "@/tool/coordinator-state"
import { Truncate } from "@/tool/truncate"
import { TestInstance } from "../fixture/fixture"
import { testEffect } from "../lib/effect"

const it = testEffect(LayerNode.compile(LayerNode.group([Agent.node, Truncate.node, BackgroundJob.node])))

for (const scenario of ["unplanned", "cancelled", "pending", "paused"] as const) {
  it.instance(`does not report incomplete ${scenario} execution as ready to finish`, () =>
    Effect.gen(function* () {
      const instance = yield* TestInstance
      const sessionID = SessionID.make(`ses_status_${scenario}`)
      const execution = createCoordinatorExecution({
        project_directory: instance.directory,
        session_id: sessionID,
        mode: "ensure",
        start_paused: scenario === "paused",
      })
      if (scenario !== "unplanned") {
        const graph = { tasks: [{ id: "task", type: "lesson", title: "Task", outputs: [] }] }
        writeTaskGraph(execution, graph)
        if (scenario === "cancelled") {
          const runtime = readTaskRuntime(execution, graph)
          setTaskCancelled(runtime.tasks.task!, "Cancelled by user")
          writeTaskRuntime(execution, runtime)
        }
      }
      const tool = yield* CoordinatorStatusTool
      const definition = yield* tool.init()
      const result = yield* definition.execute(
        {},
        {
          sessionID,
          messageID: MessageID.ascending(),
          agent: "general",
          abort: new AbortController().signal,
          messages: [],
          metadata: () => Effect.void,
          ask: () => Effect.void,
        },
      )
      expect(result.output).not.toContain("可以收工")
      expect(result.output).toContain("不得宣布完成")
      const jobs = yield* BackgroundJob.Service
      expect(yield* jobs.list()).toEqual([])
    }),
  )
}

it.instance("execution list contains only the requesting session's workflow history", () =>
  Effect.gen(function* () {
    const instance = yield* TestInstance
    const sessionID = SessionID.make("ses_history_owner")
    const own = createCoordinatorExecution({
      project_directory: instance.directory,
      session_id: sessionID,
      mode: "ensure",
    })
    const other = createCoordinatorExecution({
      project_directory: instance.directory,
      session_id: "ses_history_other",
      mode: "ensure",
    })
    const tool = yield* CoordinatorExecutionTool
    const definition = yield* tool.init()
    const result = yield* definition.execute(
      { mode: "list" },
      {
        sessionID,
        messageID: MessageID.ascending(),
        agent: "general",
        abort: new AbortController().signal,
        messages: [],
        metadata: () => Effect.void,
        ask: () => Effect.void,
      },
    )
    expect(result.output).toContain(own.id)
    expect(result.output).not.toContain(other.id)
    const fresh = yield* definition.execute(
      { mode: "list" },
      {
        sessionID: SessionID.make("ses_history_fresh"),
        messageID: MessageID.ascending(),
        agent: "general",
        abort: new AbortController().signal,
        messages: [],
        metadata: () => Effect.void,
        ask: () => Effect.void,
      },
    )
    expect(fresh.output).toBe("当前会话没有执行历史。")
  }),
)

it.instance("reports a completed task with cancelled siblings as ready to finish", () =>
  Effect.gen(function* () {
    const instance = yield* TestInstance
    const sessionID = SessionID.make("ses_status_completed")
    const execution = createCoordinatorExecution({
      project_directory: instance.directory,
      session_id: sessionID,
      mode: "ensure",
    })
    const graph = { tasks: ["done", "cancelled"].map((id) => ({ id, type: "lesson", title: id, outputs: [] })) }
    writeTaskGraph(execution, graph)
    const runtime = readTaskRuntime(execution, graph)
    issueTaskDispatch(execution.id, "done", runtime.tasks.done!, "worker")
    observeTaskDispatch(runtime.tasks.done!, "worker-job", Date.now())
    commitTaskArtifact(runtime.tasks.done!, "worker-job")
    issueTaskDispatch(execution.id, "done", runtime.tasks.done!, "reviewer")
    observeTaskDispatch(runtime.tasks.done!, "reviewer-job", Date.now())
    setTaskCompleted(runtime.tasks.done!)
    setTaskCancelled(runtime.tasks.cancelled!, "Cancelled by user")
    writeTaskRuntime(execution, runtime)
    const tool = yield* CoordinatorStatusTool
    const definition = yield* tool.init()
    const result = yield* definition.execute(
      {},
      {
        sessionID,
        messageID: MessageID.ascending(),
        agent: "general",
        abort: new AbortController().signal,
        messages: [],
        metadata: () => Effect.void,
        ask: () => Effect.void,
      },
    )
    expect(result.output).toContain("可以收工")
    expect(result.output).toContain("完成 1/2")
    expect(result.output).toContain("已取消 1")
  }),
)
