import { describe, expect, test } from "bun:test"
import { ModelV2 } from "@stodex-ai/core/model"
import { ProviderV2 } from "@stodex-ai/core/provider"
import { Effect } from "effect"
import { createFileJournalStore } from "@stodex-ai/workflow-engine"
import { mkdir, rmdir, symlink } from "node:fs/promises"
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
import { dynamicWorkflowRunsDirectory, readDynamicWorkflowRun, writeDynamicWorkflowRun } from "../../src/dynamic-workflow/persistence"
import { pollWithTimeout } from "../lib/effect"

describe("Dynamic Workflow Stodex adapter", () => {
  test("keeps custom tool names intact when normalizing Workflow tool restrictions", async () => {
    await using tmp = await tmpdir()
    const runtime = getDynamicWorkflowRuntime(tmp.path)
    const finished = Promise.withResolvers<DynamicWorkflowRunProgress>()
    const taskHost = host(new AbortController().signal, Promise.withResolvers<void>(), Promise.withResolvers<void>(), finished)
    const captured: unknown[] = []
    taskHost.task.execute = (_params, context) => {
      captured.push(context.extra?.dynamicWorkflowAllowedTools)
      return Effect.succeed({ title: "verify", metadata: {}, output: "done" })
    }
    await runtime.launch(await runtime.prepare({
      script: 'return agent("verify", { allowedTools: ["Read", "Bash", "constructor", "__proto__", "toString", "custom-tool"] })',
    }), taskHost)
    expect((await withTimeout(finished.promise)).status).toBe("completed")
    expect(captured).toEqual([["read", "bash", "constructor", "__proto__", "toString", "custom-tool"]])
  })

  test("prepares an in-project script whose path starts with two dots", async () => {
    await using tmp = await tmpdir()
    const scriptPath = path.join(tmp.path, "..workflow.js")
    await Bun.write(scriptPath, 'return "inside"')
    const runtime = getDynamicWorkflowRuntime(tmp.path)
    expect((await runtime.prepare({ scriptPath })).script).toBe('return "inside"')
    expect((await runtime.prepare({ scriptPath: "..workflow.js" })).workflowFile).toBe(scriptPath)
  })

  test.each([
    ["bigint", "return 42n", "42n"],
    ["nested bigint", "return { count: 42n }", "count: 42n"],
    ["cycle", "const value = { count: 3 }; value.self = value; return value", "[Circular"],
  ])("persists and notifies a real worker's %s result", async (_name, script, resultText) => {
    await using tmp = await tmpdir()
    const runtime = getDynamicWorkflowRuntime(tmp.path)
    const finished = Promise.withResolvers<DynamicWorkflowRunProgress>()
    const notifications: string[] = []
    const taskHost = host(new AbortController().signal, Promise.withResolvers<void>(), Promise.withResolvers<void>(), finished, undefined, notifications)
    const launched = await runtime.launch(await runtime.prepare({ script }), taskHost)
    const run = await withTimeout(finished.promise)
    expect(run.status).toBe("completed")
    expect(run.returnValue).toContain(resultText)
    expect(notifications).toHaveLength(1)
    expect(() => JSON.stringify(run)).not.toThrow()
    const saved = await Effect.runPromise(pollWithTimeout(
      Effect.promise(async () => {
        const record = await readDynamicWorkflowRun(tmp.path, launched.runId)
        return record?.status === "completed" ? record : undefined
      }),
      "workflow completion was not persisted",
    ))
    expect(saved.returnValue).toBe(run.returnValue)
    expect(JSON.parse(JSON.stringify(await runtime.listRuns()))).toMatchObject([
      { runId: launched.runId, status: "completed", returnValue: run.returnValue },
    ])
  })

  test("restores an orphaned persisted running snapshot as killed history", async () => {
    await using tmp = await tmpdir()
    await writeDynamicWorkflowRun(tmp.path, {
      runId: "wfr_orphaned",
      hostSessionID: "ses_parent",
      workflowName: "Interrupted run",
      status: "running",
      paused: true,
      phases: [{ title: "Work", status: "running" }],
      declaredPhases: ["Work"],
      currentPhase: "Work",
      agents: [{ id: 0, status: "running" }],
      agentCount: 1,
      startedAt: 1,
      updatedAt: 2,
    })
    const runtime = getDynamicWorkflowRuntime(tmp.path)
    expect(await runtime.getRun("wfr_orphaned")).toMatchObject({
      status: "killed",
      paused: false,
      agents: [{ id: 0, status: "done", resultKind: "stopped" }],
    })
    expect(runtime.control({ action: "kill", runId: "wfr_orphaned" }).ok).toBe(false)
  })

  test.each([
    { hydrated: true, action: "pause" as const },
    { hydrated: true, action: "resume" as const },
    { hydrated: true, action: "kill" as const },
    { hydrated: false, action: "pause" as const },
    { hydrated: false, action: "resume" as const },
    { hydrated: false, action: "kill" as const },
  ])("early $action preserves foreign run ownership (hydrated=$hydrated)", async ({ hydrated, action }) => {
    await using tmp = await tmpdir()
    const run: DynamicWorkflowRunProgress = {
      runId: "wfr_foreign", hostSessionID: "ses_owner", workflowName: "owner-run", status: "completed",
      phases: [], declaredPhases: [], currentPhase: null, agents: [], agentCount: 0,
      startedAt: Date.now(), updatedAt: Date.now(),
    }
    if (hydrated) await writeDynamicWorkflowRun(tmp.path, run)
    const runtime = getDynamicWorkflowRuntime(tmp.path)
    await runtime.listRuns()
    if (!hydrated) await writeDynamicWorkflowRun(tmp.path, run)
    const scriptPath = path.join(dynamicWorkflowRunsDirectory(tmp.path), run.runId, "script.js")
    await Bun.write(scriptPath, 'return "original"')
    const taskHost = host(new AbortController().signal, Promise.withResolvers<void>(), Promise.withResolvers<void>(), Promise.withResolvers<DynamicWorkflowRunProgress>())
    taskHost.context.sessionID = SessionID.make("ses_other")
    const updated: string[] = []
    taskHost.publishUpdated = (runId) => updated.push(runId)
    const prepared = await runtime.prepare({ script: 'return "foreign"', resumeFromRunId: run.runId })
    const pending = runtime.launch(prepared, taskHost)
    expect(runtime.control({ action, runId: run.runId })).toEqual({ ok: true })
    await expect(pending).rejects.toThrow("another session")
    expect(await runtime.getRun(run.runId)).toEqual(run)
    expect(await Bun.file(scriptPath).text()).toBe('return "original"')
    expect(updated).toEqual([])
    expect(runtime.control({ action: "pause", runId: run.runId }).ok).toBe(false)
  })

  test("panel resume preserves arguments, rejects other hosts and duplicate launches, and rerun has a new journal", async () => {
    await using tmp = await tmpdir()
    const runtime = getDynamicWorkflowRuntime(tmp.path)
    const launch = async (input: Parameters<typeof runtime.prepare>[0]) => {
      const finished = Promise.withResolvers<DynamicWorkflowRunProgress>()
      const taskHost = host(new AbortController().signal, Promise.withResolvers<void>(), Promise.withResolvers<void>(), finished)
      taskHost.task.execute = (params) => Effect.succeed({ title: params.description, metadata: {}, output: params.prompt })
      const result = await runtime.launch(await runtime.prepare(input), taskHost)
      await withTimeout(finished.promise)
      return result
    }
    const first = await launch({ script: 'return args', args: { target: "original" }, maxConcurrency: 7, title: "resume-args" })
    const input = { runId: first.runId, sessionID: "ses_parent", mode: "resume" as const }
    await expect(runtime.relaunch({ ...input, sessionID: "ses_other" }, launch)).rejects.toThrow("this session")
    const pending = Promise.withResolvers<void>()
    const entered = Promise.withResolvers<void>()
    const resumed = runtime.relaunch(input, async (params) => {
      expect(params).toMatchObject({ args: { target: "original" }, maxConcurrency: 7, resumeFromRunId: first.runId })
      entered.resolve()
      await pending.promise
      return launch(params)
    })
    await entered.promise
    await expect(runtime.relaunch(input, launch)).rejects.toThrow("already pending")
    pending.resolve()
    expect((await resumed).runId).toBe(first.runId)
    expect((await runtime.getRun(first.runId))?.returnValue).toEqual({ target: "original" })
    await expect(runtime.relaunch(input, async () => { throw new Error("denied") })).rejects.toThrow("denied")
    const rerun = await runtime.relaunch({ ...input, mode: "rerun" }, launch)
    expect(rerun.runId).not.toBe(first.runId)
    expect((await runtime.getRun(rerun.runId))?.returnValue).toEqual({ target: "original" })
    const otherHost = host(new AbortController().signal, Promise.withResolvers<void>(), Promise.withResolvers<void>(), Promise.withResolvers<DynamicWorkflowRunProgress>())
    otherHost.context.sessionID = SessionID.make("ses_other")
    await expect(runtime.launch(await runtime.prepare({ scriptPath: first.scriptPath, resumeFromRunId: first.runId }), otherHost)).rejects.toThrow("another session")
  })

  test("explicit resume rejects an unknown run instead of adopting its ID", async () => {
    await using tmp = await tmpdir()
    const runtime = getDynamicWorkflowRuntime(tmp.path)
    const taskHost = host(
      new AbortController().signal,
      Promise.withResolvers<void>(),
      Promise.withResolvers<void>(),
      Promise.withResolvers<DynamicWorkflowRunProgress>(),
    )
    await expect(runtime.launch(
      await runtime.prepare({ script: 'return "unexpected"', resumeFromRunId: "wfr_missing" }),
      taskHost,
    )).rejects.toThrow("was not found in this session")
    expect(runtime.control({ action: "pause", runId: "wfr_missing" }).ok).toBe(false)
  })

  test("explicit resume from the saved script recovers a failed agent and reuses completed work", async () => {
    await using tmp = await tmpdir()
    const runtime = getDynamicWorkflowRuntime(tmp.path)
    const launch = async (input: Parameters<typeof runtime.prepare>[0], limited = false) => {
      const calls: string[] = []
      const finished = Promise.withResolvers<DynamicWorkflowRunProgress>()
      const taskHost = host(new AbortController().signal, Promise.withResolvers<void>(), Promise.withResolvers<void>(), finished)
      taskHost.task.execute = (params) => {
        calls.push(params.prompt)
        const failed = limited && params.prompt === "limited"
        return Effect.succeed({
          title: params.description,
          metadata: {},
          output: failed ? "" : `<task_result>${params.prompt}</task_result>`,
          ...(failed ? { error: "Usage limit reached" } : {}),
          usage: { outputTokens: failed ? 3 : 1, tokenCount: failed ? 3 : 1, toolCount: 0 },
        })
      }
      const prepared = await runtime.prepare(input)
      const launched = await runtime.launch(prepared, taskHost)
      return { ...launched, calls, run: await withTimeout(finished.promise), sourceHash: prepared.sourceHash }
    }
    const first = await launch({ script: `
      await agent('first')
      await agent('limited')
      await agent('last')
      return budget.spent()
    ` }, true)
    expect(first.run.status).toBe("failed")
    expect(first.calls).toEqual(["first", "limited", "limited"])
    const input = { scriptPath: first.scriptPath, resumeFromRunId: first.runId }
    const second = await launch(input)
    expect(second.run).toMatchObject({ status: "completed", returnValue: 9, hostSessionID: "ses_parent" })
    expect(second.calls).toEqual(["limited", "last"])
    expect(second.run.agents).toHaveLength(3)
    expect(second.sourceHash).toBe(first.sourceHash)
    const third = await launch(input)
    expect(third.run).toMatchObject({ status: "completed", returnValue: 9 })
    expect(third.calls).toHaveLength(0)
  })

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
    expect(runtime.control({ action: "kill", runId: launched.runId }, "ses_other")).toEqual({
      ok: false,
      reason: "Workflow belongs to another session",
    })
    expect(runtime.control({ action: "kill", runId: launched.runId })).toEqual({ ok: true })
    expect((await withTimeout(finished.promise)).status).toBe("killed")
    release.resolve()
  })

  test.each([false, true])("a failed provider call records zero only when the provider reported usage (measured=%s)", async measured => {
    await using tmp = await tmpdir()
    const runtime = getDynamicWorkflowRuntime(tmp.path)
    const finished = Promise.withResolvers<DynamicWorkflowRunProgress>()
    const taskHost = host(new AbortController().signal, Promise.withResolvers<void>(), Promise.withResolvers<void>(), finished)
    taskHost.task.execute = () => Effect.succeed({
      title: "review", metadata: {}, output: "", error: "402 Insufficient Balance",
      usage: { outputTokens: 0, toolCount: 1, sessionId: "ses_review", ...(measured ? { tokenCount: 0 } : {}) },
    })
    const script = `export const meta = { name: "studio-review", description: "Review" }
      log('studio-node ' + JSON.stringify({node:'n_model',scope:'root',title:'Review',address:'root/n_model',status:'running'}))
      await agent('review', { traceAddress: 'root/n_model' })`
    await runtime.launch(await runtime.prepare({ script }), taskHost)
    const run = await withTimeout(finished.promise)
    expect(run.agents[0]).toMatchObject({ resultKind: "dead", toolCount: 1, sessionId: "ses_review" })
    expect(run.agents[0]?.tokenCount).toBe(measured ? 0 : undefined)
    expect(run.nodeTrace?.[0]?.address).toBe("root/n_model")
    expect(run.nodeTrace?.[0]?.tokenCount).toBe(measured ? 0 : undefined)
    const saved = await Effect.runPromise(pollWithTimeout(Effect.promise(async () => {
      const history = await readDynamicWorkflowRun(tmp.path, run.runId)
      return history?.status === run.status ? history : undefined
    }), "provider failure was not persisted"))
    expect(saved.nodeTrace?.[0]?.tokenCount).toBe(measured ? 0 : undefined)
  })

  test("fallback Agent usage separates latest context from authoritative output spend", async () => {
    await using tmp = await tmpdir()
    const runtime = getDynamicWorkflowRuntime(tmp.path)
    const release = Promise.withResolvers<void>()
    const finished = Promise.withResolvers<DynamicWorkflowRunProgress>()
    const taskHost = host(
      new AbortController().signal,
      Promise.withResolvers<void>(),
      release,
      finished,
    )
    taskHost.sessions = {
      messages: () => Effect.succeed([
        {
          info: {
            role: "assistant",
            providerID: "test",
            modelID: "model",
            tokens: { input: 100, output: 20, reasoning: 5, cache: { read: 30, write: 40 } },
          },
          parts: [],
        },
        {
          info: {
            role: "assistant",
            providerID: "test",
            modelID: "model",
            usageKnown: false,
            tokens: { input: 900_000, output: 800_000, reasoning: 0, cache: { read: 0, write: 0 } },
          },
          parts: [],
        },
      ]),
      get: () => Effect.succeed({
        tokens: { input: 400, output: 30, reasoning: 5, cache: { read: 50, write: 20 } },
      }),
    } as never
    release.resolve()

    await runtime.launch(await runtime.prepare({ script: 'await agent("work"); return budget.spent()' }), taskHost)

    const run = await withTimeout(finished.promise)
    expect(run.returnValue).toBe(35)
    expect(run.agents).toMatchObject([
      { status: "done", tokenCount: 195 },
    ])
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
    await writeDynamicWorkflowRun(tmp.path, terminalRun(runId))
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
    await writeDynamicWorkflowRun(tmp.path, terminalRun(runId))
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
      workflowName: "original-name",
      description: "调研 B站",
    })
    await expect(runtime.prepare({ name: "legacy" })).rejects.toThrow("was not found in .stodex/workflows")
  })

  test("rejects a scriptPath symlink that resolves outside the project", async () => {
    await using tmp = await tmpdir()
    await using outside = await tmpdir()
    await Bun.write(path.join(outside.path, "workflow.js"), 'return "outside"')
    await symlink(outside.path, path.join(tmp.path, "linked"), "junction")
    await expect(getDynamicWorkflowRuntime(tmp.path).prepare({ scriptPath: "linked/workflow.js" }))
      .rejects.toThrow("outside the project")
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

  test("observer failures cannot strand a workflow in running state", async () => {
    await using tmp = await tmpdir()
    const started = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const finished = Promise.withResolvers<DynamicWorkflowRunProgress>()
    const runtime = getDynamicWorkflowRuntime(tmp.path)
    const unsubscribe = runtime.subscribe(() => {
      throw new Error("broken progress observer")
    })
    const taskHost = host(new AbortController().signal, started, release, finished)
    taskHost.publishUpdated = () => {
      throw new Error("broken host refresh")
    }

    const launched = await runtime.launch(
      await runtime.prepare({ script: `return agent("complete despite observers")` }),
      taskHost,
    )
    await started.promise
    release.resolve()

    expect((await withTimeout(finished.promise)).status).toBe("completed")
    expect((await runtime.getRun(launched.runId))?.status).toBe("completed")
    unsubscribe()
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

test.each([false, true])(
  "whole-run stop retains spend and retries interrupted work on resume (restart=%s)",
  async (restart) => {
    await using tmp = await tmpdir()
    const runtime = getDynamicWorkflowRuntime(tmp.path)
    const started = [Promise.withResolvers<void>(), Promise.withResolvers<void>()]
    const finished = [
      Promise.withResolvers<DynamicWorkflowRunProgress>(),
      Promise.withResolvers<DynamicWorkflowRunProgress>(),
    ]
    const limits: unknown[] = []
    const taskHost = host(new AbortController().signal, started[0]!, Promise.withResolvers<void>(), finished[0]!)
    taskHost.task.execute = (_params, context) =>
      Effect.promise(async () => {
        const attempt = limits.length
        limits.push(context.extra?.dynamicWorkflowMaxTokens)
        if (attempt <= Number(restart)) {
          started[attempt]!.resolve()
          await new Promise<void>((resolve) => context.abort.addEventListener("abort", () => resolve(), { once: true }))
          return {
            title: "",
            metadata: {},
            output: "",
            error: "interrupted",
            usage: { outputTokens: 7, tokenCount: 10, toolCount: 1, sessionId: `ses_cancelled_${attempt}`, model: "test/cancelled" },
          }
        }
        return {
          title: "",
          metadata: {},
          output: "resumed answer",
          usage: { outputTokens: 4, tokenCount: 6, toolCount: 2, sessionId: "ses_resumed", model: "test/resumed" },
        }
      })
    const script = 'return agent("work", { maxTokens: 1000000 })'
    const { runId } = await runtime.launch(await runtime.prepare({ script }), taskHost)
    await withTimeout(started[0]!.promise)
    if (restart) {
      expect(runtime.control({ action: "restart_agent", runId, agentId: 0 }).ok).toBe(true)
      await withTimeout(started[1]!.promise)
    }
    expect(runtime.control({ action: "kill", runId }).ok).toBe(true)
    const stopped = await withTimeout(finished[0]!.promise)
    expect(stopped.status).toBe("killed")
    expect(stopped.agents[0]).toMatchObject({ sessionId: `ses_cancelled_${Number(restart)}`, model: "test/cancelled" })
    const journal = createFileJournalStore(dynamicWorkflowRunsDirectory(tmp.path))
    const spent = restart ? 14 : 7
    expect(await journal.readOutputTokens(runId)).toBe(spent)
    expect((await journal.read(runId))[0]?.result).toMatchObject({ kind: "dead", reason: "runagent-threw", sessionId: `ses_cancelled_${Number(restart)}`, model: "test/cancelled" })

    taskHost.notifyFinished = (run) => finished[1]!.resolve(run)
    await runtime.launch(await runtime.prepare({ script, resumeFromRunId: runId }), taskHost)
    const resumed = await withTimeout(finished[1]!.promise)
    expect(resumed.returnValue).toBe("resumed answer")
    expect(resumed.agents[0]).toMatchObject({ sessionId: "ses_resumed", model: "test/resumed" })
    expect(limits).toEqual(restart ? [1000000, 999993, 999986] : [1000000, 999993])
    expect(await journal.readOutputTokens(runId)).toBe(spent + 4)
  },
)

test("a pause requested during resumed launch stays visible when the run starts", async () => {
  await using tmp = await tmpdir()
  await writeDynamicWorkflowRun(tmp.path, terminalRun("wfr_early_pause"))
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
        usage: { outputTokens: 7, tokenCount: 10, toolCount: 1, sessionId: "ses_paused", model: "test/paused" },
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
  const stopped = await withTimeout(finished.promise)
  expect(stopped.returnValue).toBeNull()
  expect(stopped.agents[0]).toMatchObject({ sessionId: "ses_paused", model: "test/paused", tokenCount: 10, toolCount: 1 })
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

test.each([false, true])("schema processing retains usage across retry and resume (non-JSON first=%s)", async (nonJsonFirst) => {
  await using tmp = await tmpdir()
  const runtime = getDynamicWorkflowRuntime(tmp.path)
  const limits: unknown[] = []
  const finished = [Promise.withResolvers<DynamicWorkflowRunProgress>(), Promise.withResolvers<DynamicWorkflowRunProgress>()]
  const taskHost = host(new AbortController().signal, Promise.withResolvers<void>(), Promise.withResolvers<void>(), finished[0]!)
  taskHost.task.execute = (_params, context) => {
    limits.push(context.extra?.dynamicWorkflowMaxTokens)
    return Effect.succeed({
      title: "schema-agent", metadata: {},
      output: nonJsonFirst && limits.length === 1 ? "no JSON" : "{}",
      usage: { outputTokens: 3, tokenCount: 8, toolCount: 1, sessionId: `ses_schema_${limits.length}`, model: `test/model-${limits.length}` },
    })
  }
  const script = 'return agent("work", { maxTokens: 1000000, schema: { type: "invalid-type" } })'
  const launched = await runtime.launch(await runtime.prepare({ script }), taskHost)
  expect((await withTimeout(finished[0]!.promise)).status).toBe("failed")
  const journal = createFileJournalStore(dynamicWorkflowRunsDirectory(tmp.path))
  expect(limits).toEqual([1000000, 999997])
  expect(await journal.readOutputTokens(launched.runId)).toBe(6)
  expect((await journal.read(launched.runId))[0]?.result).toMatchObject({
    kind: "dead", reason: "runagent-threw", sessionId: "ses_schema_2", model: "test/model-2",
  })

  taskHost.notifyFinished = (run) => finished[1]!.resolve(run)
  await runtime.launch(await runtime.prepare({ script, resumeFromRunId: launched.runId }), taskHost)
  expect((await withTimeout(finished[1]!.promise)).status).toBe("failed")
  expect(limits).toEqual([1000000, 999997, 999994, 999991])
  expect(await journal.readOutputTokens(launched.runId)).toBe(12)
  expect((await journal.read(launched.runId))[0]?.result).toMatchObject({ sessionId: "ses_schema_4", model: "test/model-4" })
})

test("schema processing does not retry after consuming its entire allowance", async () => {
  await using tmp = await tmpdir()
  const runtime = getDynamicWorkflowRuntime(tmp.path)
  const finished = Promise.withResolvers<DynamicWorkflowRunProgress>()
  const taskHost = host(new AbortController().signal, Promise.withResolvers<void>(), Promise.withResolvers<void>(), finished)
  const limits: unknown[] = []
  taskHost.task.execute = (_params, context) => {
    limits.push(context.extra?.dynamicWorkflowMaxTokens)
    return Effect.succeed({ title: "schema-agent", metadata: {}, output: "{}", usage: { outputTokens: 3, tokenCount: 8, toolCount: 1, sessionId: "ses_exhausted" } })
  }
  const launched = await runtime.launch(await runtime.prepare({ script: 'return agent("work", { maxTokens: 3, schema: { type: "invalid-type" } })' }), taskHost)
  expect((await withTimeout(finished.promise)).status).toBe("failed")
  expect(limits).toEqual([3])
  expect(await createFileJournalStore(dynamicWorkflowRunsDirectory(tmp.path)).readOutputTokens(launched.runId)).toBe(3)
})

test.each([
  { failure: "provider", output: "", error: "provider failed" },
  { failure: "empty", output: "" },
  { failure: "non-JSON", output: "not JSON" },
  { failure: "schema mismatch", output: '{"ok":"wrong type"}' },
])("failed child identity survives retries and persisted history: $failure", async ({ output, ...scenario }) => {
  await using tmp = await tmpdir()
  const runtime = getDynamicWorkflowRuntime(tmp.path)
  const finished = Promise.withResolvers<DynamicWorkflowRunProgress>()
  const taskHost = host(new AbortController().signal, Promise.withResolvers<void>(), Promise.withResolvers<void>(), finished)
  const children: string[] = []
  taskHost.task.execute = () => {
    const sessionId = `ses_failed_${children.length + 1}`
    children.push(sessionId)
    return Effect.succeed({
      title: "failed-agent", metadata: { sessionId }, output,
      ...("error" in scenario ? { error: scenario.error } : {}),
      usage: { outputTokens: 3, tokenCount: 8, toolCount: 1, sessionId, model: `test/model-${children.length}` },
    })
  }
  const launched = await runtime.launch(await runtime.prepare({
    script: 'return agent("work", { schema: { type: "object", properties: { ok: { type: "boolean" } }, required: ["ok"] } })',
  }), taskHost)
  const run = await withTimeout(finished.promise)
  expect(run.status).toBe("failed")
  expect(children).toEqual(["ses_failed_1", "ses_failed_2"])
  expect(run.agents[0]).toMatchObject({ resultKind: "dead", sessionId: "ses_failed_2", model: "test/model-2", tokenCount: 8, toolCount: 1 })
  const saved = await Effect.runPromise(pollWithTimeout(Effect.promise(async () => {
    const record = await readDynamicWorkflowRun(tmp.path, launched.runId)
    return record?.status === "failed" ? record : undefined
  }), "failed Workflow was not persisted"))
  expect(saved.agents[0]).toMatchObject({ sessionId: "ses_failed_2", model: "test/model-2", tokenCount: 8, toolCount: 1 })
  expect((await createFileJournalStore(dynamicWorkflowRunsDirectory(tmp.path)).read(launched.runId))[0]?.result).toMatchObject({ sessionId: "ses_failed_2", usage: { outputTokens: 6 } })
})

test("replays an individually stopped child with its saved identity and usage", async () => {
  await using tmp = await tmpdir()
  const runtime = getDynamicWorkflowRuntime(tmp.path)
  const started = Promise.withResolvers<void>()
  const finished = [Promise.withResolvers<DynamicWorkflowRunProgress>(), Promise.withResolvers<DynamicWorkflowRunProgress>()]
  const taskHost = host(new AbortController().signal, started, Promise.withResolvers<void>(), finished[0]!)
  const calls: string[] = []
  taskHost.task.execute = (_params, context) => Effect.promise(async () => {
    calls.push("ses_stopped")
    started.resolve()
    await new Promise<void>((resolve) => context.abort.addEventListener("abort", () => resolve(), { once: true }))
    return { title: "stopped-agent", metadata: {}, output: "", error: "stopped", usage: { outputTokens: 3, tokenCount: 8, toolCount: 1, sessionId: "ses_stopped", model: "test/stopped" } }
  })
  const script = 'return agent("work")'
  const launched = await runtime.launch(await runtime.prepare({ script }), taskHost)
  await withTimeout(started.promise)
  expect(runtime.control({ action: "kill_agent", runId: launched.runId, agentId: 0 }).ok).toBe(true)
  expect((await withTimeout(finished[0]!.promise)).agents[0]).toMatchObject({ resultKind: "stopped", sessionId: "ses_stopped", model: "test/stopped" })
  taskHost.notifyFinished = (run) => finished[1]!.resolve(run)
  await runtime.launch(await runtime.prepare({ script, resumeFromRunId: launched.runId }), taskHost)
  const resumed = await withTimeout(finished[1]!.promise)
  expect(resumed.returnValue).toBeNull()
  expect(resumed.agents[0]).toMatchObject({ resultKind: "stopped", sessionId: "ses_stopped", model: "test/stopped" })
  expect(calls).toEqual(["ses_stopped"])
  expect(await createFileJournalStore(dynamicWorkflowRunsDirectory(tmp.path)).readOutputTokens(launched.runId)).toBe(3)
})

test.each([false, true])("replacement throws retain prior restart spend and identity (final failure=%s)", async (failure) => {
  await using tmp = await tmpdir()
  const runtime = getDynamicWorkflowRuntime(tmp.path)
  const started = Promise.withResolvers<void>()
  const finished = Promise.withResolvers<DynamicWorkflowRunProgress>()
  const taskHost = host(new AbortController().signal, started, Promise.withResolvers<void>(), finished)
  const limits: unknown[] = []
  taskHost.task.execute = (_params, context) => {
    limits.push(context.extra?.dynamicWorkflowMaxTokens)
    if (limits.length === 1) return Effect.promise(async () => {
      started.resolve()
      await new Promise<void>((resolve) => context.abort.addEventListener("abort", () => resolve(), { once: true }))
      return { title: "first-agent", metadata: {}, output: "", error: "interrupted", usage: { outputTokens: 3, tokenCount: 8, toolCount: 1, sessionId: "ses_before_throw", model: "test/first" } }
    })
    if (limits.length === 2 || failure) throw new Error("replacement failed before creating a child")
    return Effect.succeed({ title: "retry-agent", metadata: {}, output: "done", usage: { outputTokens: 2, tokenCount: 5, toolCount: 1, sessionId: "ses_recovered", model: "test/recovered" } })
  }
  const launched = await runtime.launch(await runtime.prepare({ script: 'return agent("work", { maxTokens: 10 })' }), taskHost)
  await withTimeout(started.promise)
  expect(runtime.control({ action: "restart_agent", runId: launched.runId, agentId: 0 }).ok).toBe(true)
  const run = await withTimeout(finished.promise)
  const journal = createFileJournalStore(dynamicWorkflowRunsDirectory(tmp.path))
  expect(limits).toEqual([10, 7, 7])
  expect(run.status).toBe(failure ? "failed" : "completed")
  expect(await journal.readOutputTokens(launched.runId)).toBe(failure ? 3 : 5)
  expect((await journal.read(launched.runId))[0]?.result).toMatchObject({
    sessionId: failure ? "ses_before_throw" : "ses_recovered",
    model: failure ? "test/first" : "test/recovered",
  })
})

test("whole-run stop preserves the last child while its replacement is paused", async () => {
  await using tmp = await tmpdir()
  const runtime = getDynamicWorkflowRuntime(tmp.path)
  const started = Promise.withResolvers<void>()
  const finished = Promise.withResolvers<DynamicWorkflowRunProgress>()
  const taskHost = host(new AbortController().signal, started, Promise.withResolvers<void>(), finished)
  taskHost.task.execute = (_params, context) => Effect.promise(async () => {
    started.resolve()
    await new Promise<void>((resolve) => context.abort.addEventListener("abort", () => resolve(), { once: true }))
    return {
      title: "last-child", metadata: {}, output: "", error: "interrupted",
      usage: { outputTokens: 3, tokenCount: 8, toolCount: 1, sessionId: "ses_before_pause", model: "test/before-pause" },
    }
  })
  const launched = await runtime.launch(await runtime.prepare({ script: 'return agent("work")' }), taskHost)
  await withTimeout(started.promise)
  expect(runtime.control({ action: "pause", runId: launched.runId }).ok).toBe(true)
  expect(runtime.control({ action: "restart_agent", runId: launched.runId, agentId: 0 }).ok).toBe(true)
  await runWhere(runtime, launched.runId, (run) => run.agents[0]?.tokenCount === 8 && run.agents[0]?.sessionId === undefined)
  expect(runtime.control({ action: "kill", runId: launched.runId }).ok).toBe(true)
  const stopped = await withTimeout(finished.promise)
  expect(stopped.status).toBe("killed")
  expect(stopped.agents[0]).toMatchObject({ resultKind: "stopped", sessionId: "ses_before_pause", model: "test/before-pause", tokenCount: 8, toolCount: 1 })
  const journal = createFileJournalStore(dynamicWorkflowRunsDirectory(tmp.path))
  expect(await journal.readOutputTokens(launched.runId)).toBe(3)
  expect((await journal.read(launched.runId))[0]?.result).toMatchObject({ kind: "dead", reason: "runagent-threw", sessionId: "ses_before_pause" })
  const saved = await Effect.runPromise(pollWithTimeout(Effect.promise(async () => {
    const record = await readDynamicWorkflowRun(tmp.path, launched.runId)
    return record?.status === "killed" ? record : undefined
  }), "killed Workflow was not persisted"))
  expect(saved.agents[0]).toMatchObject({ sessionId: "ses_before_pause", model: "test/before-pause" })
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
    sessions: {
      messages: () => Effect.succeed([]),
      get: () => Effect.succeed({
        tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
      }),
    } as never,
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

function terminalRun(runId: string): DynamicWorkflowRunProgress {
  return {
    runId,
    hostSessionID: "ses_parent",
    workflowName: "Previous run",
    status: "failed",
    phases: [],
    declaredPhases: [],
    currentPhase: null,
    agents: [],
    agentCount: 0,
    startedAt: 1,
    updatedAt: 1,
  }
}
