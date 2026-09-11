import { describe, expect, test } from "bun:test"
import { ModelV2 } from "@opencode-ai/core/model"
import { ProviderV2 } from "@opencode-ai/core/provider"
import { Effect } from "effect"
import { mkdir, rmdir } from "node:fs/promises"
import path from "node:path"
import { resolveDynamicWorkflowAgent } from "../../src/dynamic-workflow/agent"
import { getDynamicWorkflowRuntime, type DynamicWorkflowHost } from "../../src/dynamic-workflow/runtime"
import {
  createDynamicWorkflowProgressBus,
  createDynamicWorkflowProgressStore,
  type DynamicWorkflowRunProgress,
} from "../../src/dynamic-workflow/progress"
import { MessageID, SessionID } from "../../src/session/schema"
import { tmpdir } from "../fixture/fixture"

describe("Dynamic Workflow Stodex adapter", () => {
  test("a returning script retains its unawaited agent and can still be stopped", async () => {
    await using tmp = await tmpdir()
    const runtime = getDynamicWorkflowRuntime(tmp.path)
    const started = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const finished = Promise.withResolvers<DynamicWorkflowRunProgress>()
    const launched = await runtime.launch(
      await runtime.prepare({ script: 'agent("work"); return "finished"' }),
      host(new AbortController().signal, started, release, finished),
    )
    await withTimeout(started.promise)
    expect((await runtime.getRun(launched.runId))?.status).toBe("running")
    expect((await runtime.getRun(launched.runId))?.hostSessionID).toBe("ses_parent")
    expect(runtime.control({ action: "kill", runId: launched.runId })).toEqual({ ok: true })
    expect((await withTimeout(finished.promise)).status).toBe("killed")
    release.resolve()
  })

  test("a script exception cancels its outstanding host agent before terminal notification", async () => {
    await using tmp = await tmpdir()
    const runtime = getDynamicWorkflowRuntime(tmp.path)
    const started = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const finished = Promise.withResolvers<DynamicWorkflowRunProgress>()
    const taskHost = host(new AbortController().signal, started, release, finished)
    const aborted = Promise.withResolvers<void>()
    const execute = taskHost.task.execute
    taskHost.task.execute = (params, context) => {
      context.abort.addEventListener("abort", () => aborted.resolve(), { once: true })
      return execute(params, context)
    }
    await runtime.launch(await runtime.prepare({ script: 'agent("work"); throw new Error("script failed")' }), taskHost)
    expect((await withTimeout(finished.promise)).status).toBe("failed")
    await withTimeout(aborted.promise)
    release.resolve()
  })

  test("kill during launch persistence prevents an already cancelled run from executing", async () => {
    await using tmp = await tmpdir()
    const runtime = getDynamicWorkflowRuntime(tmp.path)
    const runId = "wfr_cancel_before_script"
    const finished = Promise.withResolvers<DynamicWorkflowRunProgress>()
    const prepared = await runtime.prepare({ script: 'return "must not execute"', resumeFromRunId: runId })
    const launching = runtime.launch(
      prepared,
      host(new AbortController().signal, Promise.withResolvers<void>(), Promise.withResolvers<void>(), finished),
    )
    expect(runtime.control({ action: "kill", runId })).toEqual({ ok: true })
    await launching
    expect((await withTimeout(finished.promise)).status).toBe("killed")
  })

  test("a snapshot write failure does not launch work or leave its run registered", async () => {
    await using tmp = await tmpdir()
    const runtime = getDynamicWorkflowRuntime(tmp.path)
    const runId = "wfr_failed_snapshot"
    const destination = path.join(tmp.path, ".stodex/workflow-runs", runId, "script.js")
    await mkdir(destination, { recursive: true })
    const finished = Promise.withResolvers<DynamicWorkflowRunProgress>()
    const taskHost = host(
      new AbortController().signal,
      Promise.withResolvers<void>(),
      Promise.withResolvers<void>(),
      finished,
    )
    const prepared = await runtime.prepare({ script: 'return "saved launch"', resumeFromRunId: runId })
    await expect(runtime.launch(prepared, taskHost)).rejects.toThrow()
    expect(runtime.control({ action: "pause", runId }).ok).toBe(false)
    await rmdir(destination)
    await runtime.launch(prepared, taskHost)
    expect((await withTimeout(finished.promise)).returnValue).toBe("saved launch")
  })

  test("resumed progress drops prior agents and errors before replaying current journal entries", () => {
    const bus = createDynamicWorkflowProgressBus()
    const store = createDynamicWorkflowProgressStore(bus)
    bus.emit({ type: "run_started", runId: "wfr_resume", workflowName: "Original", meta: null })
    bus.emit({ type: "agent_started", runId: "wfr_resume", agentId: 0, label: "Old Agent", phase: "Removed" })
    bus.emit({ type: "phase_started", runId: "wfr_resume", phase: "Removed" })
    bus.emit({ type: "run_done", runId: "wfr_resume", status: "failed", error: "Previous failure" })
    bus.emit({ type: "run_started", runId: "wfr_resume", workflowName: "Resumed", meta: null })
    expect(store.get("wfr_resume")).toMatchObject({ agents: [], agentCount: 0, phases: [], currentPhase: null })
    expect(store.get("wfr_resume")?.error).toBeUndefined()
    bus.emit({ type: "run_done", runId: "wfr_resume", status: "completed", returnValue: "Current result" })
    expect(store.get("wfr_resume")).toMatchObject({
      workflowName: "Resumed",
      status: "completed",
      returnValue: "Current result",
    })
  })

  test("keeps ordinary agents separate from coordinator state-machine roles", () => {
    expect(resolveDynamicWorkflowAgent()).toBe("general")
    expect(resolveDynamicWorkflowAgent("general")).toBe("general")
    expect(resolveDynamicWorkflowAgent("explore")).toBe("explore")
    expect(resolveDynamicWorkflowAgent("plan")).toBe("plan")
    for (const role of ["coordinator", "intake", "architect", "scheduler", "worker", "reviewer"]) {
      expect(resolveDynamicWorkflowAgent(role)).toBe("general")
    }
  })

  test("discovers named workflows only from .stodex/workflows", async () => {
    await using tmp = await tmpdir()
    await mkdir(path.join(tmp.path, ".stodex", "workflows"), { recursive: true })
    await mkdir(path.join(tmp.path, ".claude", "workflows"), { recursive: true })
    await Bun.write(path.join(tmp.path, ".stodex", "workflows", "current.ts"), 'export const meta = { name: "original-name", description: "调研 B站" }; return 1')
    await Bun.write(path.join(tmp.path, ".claude", "workflows", "legacy.ts"), "return 2")
    const runtime = getDynamicWorkflowRuntime(tmp.path)

    const names = await runtime.listNamed()
    expect(names).toContain("current")
    expect(names).not.toContain("legacy")
    expect(await runtime.prepare({ name: "current" })).toMatchObject({
      workflowFile: path.join(tmp.path, ".stodex", "workflows", "current.ts"),
      workflowName: "current",
      description: "调研 B站",
    })
    await expect(runtime.prepare({ name: "legacy" })).rejects.toThrow("was not found in .stodex/workflows")
  })

  test.each(["调研 B站热搜数据与推荐系统方案", "Research Bilibili trends and recommendation design"])("keeps the English Workflow name separate from its summary: %s", async (description) => {
    await using tmp = await tmpdir()
    const runtime = getDynamicWorkflowRuntime(tmp.path)
    const script = 'export const meta = { name: "research-workflow", description: "Research" }; return "done"'
    const finished = Promise.withResolvers<DynamicWorkflowRunProgress>()
    const launched = await runtime.launch(
      await runtime.prepare({ script, title: "B站推荐系统调研", description }),
      host(new AbortController().signal, Promise.withResolvers<void>(), Promise.withResolvers<void>(), finished),
    )
    expect(await withTimeout(finished.promise)).toMatchObject({ workflowName: "research-workflow", description })
    expect(await runtime.getRun(launched.runId)).toMatchObject({ workflowName: "research-workflow", description })
    const plain = await runtime.prepare({ script })
    const titled = await runtime.prepare({ script, title: "Research overview" })
    expect(titled.workflowName).toBe("research-workflow")
    expect(titled.description).toBe("Research")
    expect(titled.workflowID).toBe(plain.workflowID)
    expect(titled.grantKey).toBe(plain.grantKey)
    expect(launched.runId).not.toBe("research-workflow")
  })

  test("projects engine events into the API and TUI progress shape", () => {
    const bus = createDynamicWorkflowProgressBus()
    const store = createDynamicWorkflowProgressStore(bus)

    bus.emit({
      type: "run_started",
      runId: "wfr_test",
      workflowName: "review-code",
      meta: {
        name: "review-code",
        description: "Review source in two phases",
        phases: [{ title: "Scan" }, { title: "Verify" }],
      },
    })
    bus.emit({ type: "phase_started", runId: "wfr_test", phase: "Scan" })
    bus.emit({
      type: "agent_started",
      runId: "wfr_test",
      agentId: 1,
      label: "scan:source",
      phase: "Scan",
      agentType: "explore",
    })
    bus.emit({
      type: "agent_progress",
      runId: "wfr_test",
      agentId: 1,
      tokenCount: 1200,
      toolCount: 2,
    })
    bus.emit({
      type: "agent_done",
      runId: "wfr_test",
      agentId: 1,
      label: "scan:source",
      phase: "Scan",
      result: {
        kind: "ok",
        output: "done",
        usage: { outputTokens: 200 },
        tokenCount: 1400,
        toolCount: 3,
        model: "test/model",
      },
    })
    bus.emit({ type: "phase_done", runId: "wfr_test", phase: "Scan" })
    bus.emit({ type: "run_done", runId: "wfr_test", status: "completed", returnValue: { findings: 1 } })

    expect(store.list()).toHaveLength(1)
    expect(store.get("wfr_test")).toMatchObject({
      workflowName: "review-code",
      description: "Review source in two phases",
      declaredPhases: ["Scan", "Verify"],
      status: "completed",
      currentPhase: null,
      phases: [{ title: "Scan", status: "done" }],
      agentCount: 1,
      returnValue: { findings: 1 },
      agents: [
        {
          id: 1,
          label: "scan:source",
          phase: "Scan",
          agentType: "explore",
          status: "done",
          resultKind: "ok",
          outputShape: "text",
          tokenCount: 1400,
          toolCount: 3,
          model: "test/model",
        },
      ],
    })
  })

  test("keeps a launched workflow alive after its provider turn ends", async () => {
    await using tmp = await tmpdir()
    const parent = new AbortController()
    const started = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const finished = Promise.withResolvers<DynamicWorkflowRunProgress>()
    const notifications: string[] = []
    const runtime = getDynamicWorkflowRuntime(tmp.path)
    const prepared = await runtime.prepare({ script: `return agent("inspect read-only state")` })
    const launched = await runtime.launch(
      prepared,
      host(parent.signal, started, release, finished, undefined, notifications),
    )

    await started.promise
    parent.abort()
    expect((await runtime.getRun(launched.runId))?.status).toBe("running")
    release.resolve()

    expect((await withTimeout(finished.promise)).status).toBe("completed")
    expect(notifications).toHaveLength(1)
    expect(notifications[0]).toContain(`<task-id>${launched.runId}</task-id>`)
    expect(notifications[0]).toContain("completed successfully")
    expect((await runtime.getRun(launched.runId))?.agents).toMatchObject([
      {
        id: 0,
        status: "done",
        resultKind: "ok",
      },
    ])
  })

  test("fails a direct final agent that completes without output", async () => {
    await using tmp = await tmpdir()
    const started = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const finished = Promise.withResolvers<DynamicWorkflowRunProgress>()
    const runtime = getDynamicWorkflowRuntime(tmp.path)
    const prepared = await runtime.prepare({ script: `return agent("synthesize final result", { label: "final" })` })

    await runtime.launch(
      prepared,
      host(
        new AbortController().signal,
        started,
        release,
        finished,
        undefined,
        undefined,
        "<task_result></task_result>",
      ),
    )

    await started.promise
    release.resolve()
    const run = await withTimeout(finished.promise)
    expect(run.status).toBe("failed")
    expect(run.error).toContain('agent "final" failed (no-structured-output)')
    expect(run.agents).toMatchObject([{ status: "done", resultKind: "dead" }])
  })

  test("passes the exact prompt and ordinary agent type to TaskTool", async () => {
    await using tmp = await tmpdir()
    const started = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const finished = Promise.withResolvers<DynamicWorkflowRunProgress>()
    const received = Promise.withResolvers<{
      description: string
      prompt: string
      subagent_type: string
    }>()
    const runtime = getDynamicWorkflowRuntime(tmp.path)
    const prepared = await runtime.prepare({
      script: `return agent("repeat this exact prompt", { agentType: "plan", label: "echo" })`,
    })

    await runtime.launch(prepared, host(new AbortController().signal, started, release, finished, received))

    expect(await received.promise).toMatchObject({
      description: "echo",
      prompt: "repeat this exact prompt",
      subagent_type: "plan",
    })
    release.resolve()
    expect((await withTimeout(finished.promise)).status).toBe("completed")
  })

  test("still kills a detached workflow through its explicit control path", async () => {
    await using tmp = await tmpdir()
    const started = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const finished = Promise.withResolvers<DynamicWorkflowRunProgress>()
    const runtime = getDynamicWorkflowRuntime(tmp.path)
    const prepared = await runtime.prepare({ script: `return agent("wait for explicit stop")` })
    const launched = await runtime.launch(prepared, host(new AbortController().signal, started, release, finished))

    await started.promise
    expect(runtime.control({ action: "kill", runId: launched.runId })).toEqual({ ok: true })
    expect((await withTimeout(finished.promise)).status).toBe("killed")
  })
})

test("pause holds continuation, resume preserves completed work, and stop releases a paused run", async () => {
  await using tmp = await tmpdir()
  const runtime = getDynamicWorkflowRuntime(tmp.path)
  const first = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const finished = Promise.withResolvers<DynamicWorkflowRunProgress>()
  const calls: string[] = []
  const taskHost = host(new AbortController().signal, first, release, finished)
  const execute = taskHost.task.execute
  taskHost.task.execute = (params, context) => {
    calls.push(params.prompt)
    return execute(params, context)
  }
  const { runId } = await runtime.launch(
    await runtime.prepare({ script: 'await agent("first"); return agent("second")' }),
    taskHost,
  )
  await withTimeout(first.promise)
  expect(runtime.control({ action: "pause", runId })).toEqual({ ok: true })
  release.resolve()
  await runWhere(runtime, runId, (run) => run.agents[0]?.status === "done")
  expect((await runtime.getRun(runId))?.paused).toBe(true)
  expect(calls).toEqual(["first"])
  expect(runtime.control({ action: "resume", runId })).toEqual({ ok: true })
  expect((await withTimeout(finished.promise)).status).toBe("completed")
  expect(calls).toEqual(["first", "second"])

  const started = Promise.withResolvers<void>()
  const held = Promise.withResolvers<void>()
  const stopped = Promise.withResolvers<DynamicWorkflowRunProgress>()
  const launched = await runtime.launch(
    await runtime.prepare({ script: 'await agent("first"); return agent("second")' }),
    host(new AbortController().signal, started, held, stopped),
  )
  await withTimeout(started.promise)
  runtime.control({ action: "pause", runId: launched.runId })
  held.resolve()
  await runWhere(runtime, launched.runId, (run) => run.agents[0]?.status === "done")
  expect(runtime.control({ action: "kill", runId: launched.runId })).toEqual({ ok: true })
  expect((await withTimeout(stopped.promise)).status).toBe("killed")
})

test("restart settles the previous agent before replacement and charges both attempts", async () => {
  await using tmp = await tmpdir()
  const runtime = getDynamicWorkflowRuntime(tmp.path)
  const started = Promise.withResolvers<void>()
  const settled = Promise.withResolvers<void>()
  const replacement = Promise.withResolvers<void>()
  const finished = Promise.withResolvers<DynamicWorkflowRunProgress>()
  const taskHost = host(new AbortController().signal, started, settled, finished)
  const allowance: unknown[] = []
  const order: string[] = []
  taskHost.task.execute = (_params, context) =>
    Effect.promise(async () => {
      allowance.push(context.extra?.dynamicWorkflowMaxTokens)
      if (allowance.length === 1) {
        started.resolve()
        await new Promise<void>((resolve) => context.abort.addEventListener("abort", () => resolve(), { once: true }))
        order.push("aborted")
        await settled.promise
        order.push("settled")
        return {
          title: "",
          metadata: {},
          output: "",
          error: "interrupted",
          usage: { outputTokens: 7, tokenCount: 10, toolCount: 1 },
        }
      }
      order.push("replacement")
      replacement.resolve()
      return {
        title: "",
        metadata: {},
        output: "replacement answer",
        usage: { outputTokens: 4, tokenCount: 6, toolCount: 2 },
      }
    })
  const { runId } = await runtime.launch(
    await runtime.prepare({ script: 'return agent("work", { maxTokens: 20 })' }),
    taskHost,
  )
  await withTimeout(started.promise)
  expect(runtime.control({ action: "restart_agent", runId, agentId: 0 })).toEqual({ ok: true })
  expect(runtime.control({ action: "restart_agent", runId, agentId: 0 }).ok).toBe(false)
  expect(allowance).toEqual([20])
  settled.resolve()
  await withTimeout(replacement.promise)
  const result = await withTimeout(finished.promise)
  expect(order).toEqual(["aborted", "settled", "replacement"])
  expect(allowance).toEqual([20, 13])
  expect(result.status).toBe("completed")
  expect(result.agents).toMatchObject([{ id: 0, status: "done", resultKind: "ok", tokenCount: 16, toolCount: 3 }])
  const journal = await Bun.file(path.join(tmp.path, ".stodex/workflow-runs", runId, "journal.jsonl")).text()
  expect(journal).toContain('"outputTokens":11')
})

test("a pause requested during resumed launch stays visible when the run starts", async () => {
  await using tmp = await tmpdir()
  const runtime = getDynamicWorkflowRuntime(tmp.path)
  const started = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const finished = Promise.withResolvers<DynamicWorkflowRunProgress>()
  const prepared = await runtime.prepare({
    script: 'return agent("paused launch")',
    title: "Paused launch",
    resumeFromRunId: "wfr_early_pause",
  })
  const launching = runtime.launch(prepared, host(new AbortController().signal, started, release, finished))
  expect(runtime.control({ action: "pause", runId: "wfr_early_pause" }).ok).toBe(true)
  const { runId } = await launching
  await runWhere(runtime, runId, (run) => run.workflowName === "Paused launch")
  expect((await runtime.getRun(runId))?.paused).toBe(true)
  expect(runtime.control({ action: "resume", runId }).ok).toBe(true)
  await withTimeout(started.promise)
  release.resolve()
  expect((await withTimeout(finished.promise)).status).toBe("completed")
})

test("a paused replacement remains individually stoppable without starting another provider call", async () => {
  await using tmp = await tmpdir()
  const runtime = getDynamicWorkflowRuntime(tmp.path)
  const started = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const finished = Promise.withResolvers<DynamicWorkflowRunProgress>()
  const taskHost = host(new AbortController().signal, started, release, finished)
  let calls = 0
  taskHost.task.execute = (_params, context) =>
    Effect.promise(async () => {
      calls++
      started.resolve()
      await new Promise<void>((resolve) => context.abort.addEventListener("abort", () => resolve(), { once: true }))
      return {
        title: "",
        metadata: {},
        output: "",
        error: "interrupted",
        usage: { outputTokens: 7, tokenCount: 10, toolCount: 1 },
      }
    })
  const { runId } = await runtime.launch(await runtime.prepare({ script: 'return agent("pause and stop")' }), taskHost)
  await withTimeout(started.promise)
  expect(runtime.control({ action: "pause", runId }).ok).toBe(true)
  expect(runtime.control({ action: "restart_agent", runId, agentId: 0 }).ok).toBe(true)
  await runWhere(
    runtime,
    runId,
    (run) => run.agents[0]?.status === "running" && run.agents[0]?.tokenCount !== undefined,
  )
  // Store progress is published synchronously; allow the replacement's pause gate to be registered.
  await Promise.resolve()
  expect(runtime.control({ action: "kill_agent", runId, agentId: 0 }).ok).toBe(true)
  await runWhere(runtime, runId, (run) => run.agents[0]?.resultKind === "stopped")
  expect(calls).toBe(1)
  expect(runtime.control({ action: "resume", runId }).ok).toBe(true)
  expect((await withTimeout(finished.promise)).returnValue).toBeNull()
  release.resolve()
})

test("stopping one direct agent returns null without retrying it or stopping its siblings", async () => {
  await using tmp = await tmpdir()
  const runtime = getDynamicWorkflowRuntime(tmp.path)
  const started = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const finished = Promise.withResolvers<DynamicWorkflowRunProgress>()
  const calls: string[] = []
  const taskHost = host(new AbortController().signal, started, release, finished)
  const execute = taskHost.task.execute
  taskHost.task.execute = (params, context) => {
    calls.push(params.prompt)
    if (params.prompt === "later")
      return Effect.succeed({
        title: "",
        metadata: {},
        output: "later result",
        usage: { outputTokens: 2, tokenCount: 2, toolCount: 0 },
      })
    return execute(params, context)
  }
  const { runId } = await runtime.launch(
    await runtime.prepare({
      script: 'const first = await agent("stop"); const next = await agent("later"); return { first, next }',
    }),
    taskHost,
  )
  await withTimeout(started.promise)
  expect(runtime.control({ action: "kill_agent", runId, agentId: 0 })).toEqual({ ok: true })
  const result = await withTimeout(finished.promise)
  expect(result.returnValue).toEqual({ first: null, next: "later result" })
  expect(result.agents[0]?.resultKind).toBe("stopped")
  expect(calls).toEqual(["stop", "later"])
  release.resolve()
})

async function runWhere(
  runtime: ReturnType<typeof getDynamicWorkflowRuntime>,
  runId: string,
  predicate: (run: DynamicWorkflowRunProgress) => boolean,
) {
  const ready = Promise.withResolvers<void>()
  const check = () => {
    void runtime.getRun(runId).then((run) => {
      if (run && predicate(run)) ready.resolve()
    })
  }
  const unsubscribe = runtime.subscribe(check)
  check()
  try {
    await withTimeout(ready.promise)
  } finally {
    unsubscribe()
  }
}

function host(
  parent: AbortSignal,
  started: PromiseWithResolvers<void>,
  release: PromiseWithResolvers<void>,
  finished: PromiseWithResolvers<DynamicWorkflowRunProgress>,
  received?: PromiseWithResolvers<{
    description: string
    prompt: string
    subagent_type: string
  }>,
  notifications?: string[],
  taskOutput = "<task_result>done</task_result>",
): DynamicWorkflowHost {
  const promise = <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.runPromise(effect as Effect.Effect<A, E, never>)
  return {
    task: {
      execute: (params, context) =>
        Effect.promise(
          () =>
            new Promise((resolve, reject) => {
              const abort = () => reject(new DOMException("Aborted", "AbortError"))
              context.abort.addEventListener("abort", abort, { once: true })
              received?.resolve(params)
              started.resolve()
              void release.promise.then(() => {
                context.abort.removeEventListener("abort", abort)
                resolve({
                  title: "",
                  metadata: {
                    parentSessionId: SessionID.make("ses_parent"),
                    sessionId: SessionID.make("ses_child"),
                    model: {
                      modelID: ModelV2.ID.make("test-model"),
                      providerID: ProviderV2.ID.make("test-provider"),
                    },
                  },
                  output: taskOutput,
                })
              })
            }),
        ),
    } as DynamicWorkflowHost["task"],
    bridge: { promise } as DynamicWorkflowHost["bridge"],
    context: {
      sessionID: SessionID.make("ses_parent"),
      messageID: MessageID.make("msg_parent"),
      agent: "general",
      abort: parent,
      messages: [],
      metadata: () => Effect.void,
      ask: () => Effect.void,
    },
    sessions: { messages: () => Effect.succeed([]) } as never,
    interactive: true,
    publishUpdated() {},
    notifyFinished(run, message) {
      notifications?.push(message)
      finished.resolve(run)
    },
  }
}

function withTimeout<T>(promise: Promise<T>) {
  return Promise.race([
    promise,
    Bun.sleep(2_000).then(() => Promise.reject(new Error("Dynamic Workflow did not finish"))),
  ])
}
