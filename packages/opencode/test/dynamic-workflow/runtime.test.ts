import { describe, expect, test } from "bun:test"
import { ModelV2 } from "@opencode-ai/core/model"
import { ProviderV2 } from "@opencode-ai/core/provider"
import { Effect } from "effect"
import { mkdir } from "node:fs/promises"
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
    expect((await runtime.getRun(launched.runId))?.status).toBe('running')
    expect(runtime.control({ action: 'kill', runId: launched.runId })).toEqual({ ok: true })
    expect((await withTimeout(finished.promise)).status).toBe('killed')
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
      context.abort.addEventListener('abort', () => aborted.resolve(), { once: true })
      return execute(params, context)
    }
    await runtime.launch(await runtime.prepare({ script: 'agent("work"); throw new Error("script failed")' }), taskHost)
    expect((await withTimeout(finished.promise)).status).toBe('failed')
    await withTimeout(aborted.promise)
    release.resolve()
  })

  test("kill during launch persistence prevents an already cancelled run from executing", async () => {
    await using tmp = await tmpdir()
    const runtime = getDynamicWorkflowRuntime(tmp.path)
    const runId = 'wfr_cancel_before_script'
    const finished = Promise.withResolvers<DynamicWorkflowRunProgress>()
    const prepared = await runtime.prepare({ script: 'return "must not execute"', resumeFromRunId: runId })
    const launching = runtime.launch(prepared, host(new AbortController().signal, Promise.withResolvers<void>(), Promise.withResolvers<void>(), finished))
    expect(runtime.control({ action: 'kill', runId })).toEqual({ ok: true })
    await launching
    expect((await withTimeout(finished.promise)).status).toBe('killed')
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
    await Bun.write(path.join(tmp.path, ".stodex", "workflows", "current.ts"), "return 1")
    await Bun.write(path.join(tmp.path, ".claude", "workflows", "legacy.ts"), "return 2")
    const runtime = getDynamicWorkflowRuntime(tmp.path)

    expect(await runtime.listNamed()).toEqual(["current"])
    expect((await runtime.prepare({ name: "current" })).workflowFile).toBe(
      path.join(tmp.path, ".stodex", "workflows", "current.ts"),
    )
    await expect(runtime.prepare({ name: "legacy" })).rejects.toThrow("was not found in .stodex/workflows")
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
