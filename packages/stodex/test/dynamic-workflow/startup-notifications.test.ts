import { expect, test } from "bun:test"
import { Effect } from "effect"
import path from "node:path"
import { createHostHandle, runWorkflow, type WorkflowPorts } from "@stodex-ai/workflow-engine"
import { installDynamicWorkflowNotifications } from "../../src/dynamic-workflow/notifications"
import {
  createDynamicWorkflowProgressBus,
  createDynamicWorkflowProgressStore,
  type DynamicWorkflowRunProgress,
} from "../../src/dynamic-workflow/progress"
import { dynamicWorkflowRunsDirectory, writeDynamicWorkflowRun } from "../../src/dynamic-workflow/persistence"
import { getDynamicWorkflowRuntime, type DynamicWorkflowHost } from "../../src/dynamic-workflow/runtime"
import { MessageID, SessionID } from "../../src/session/schema"
import { tmpdir } from "../fixture/fixture"
import { awaitWithTimeout } from "../lib/effect"

for (const history of ["live", "hydrated"] as const) {
  test(`journal startup failure notifies every ${history} failed run attempt and clears prior progress`, async () => {
    await using tmp = await tmpdir()
    const runId = "wfr_startup_failure"
    if (history === "hydrated") await writeDynamicWorkflowRun(tmp.path, historicalRun(runId))
    const runtime = getDynamicWorkflowRuntime(tmp.path)
    const fixture = host(runtime)
    const script = `export const meta = { name: 'recover-work', description: 'Original', phases: [{ title: 'Scan' }] }; phase('Old'); await agent('previous'); throw new Error('old failure')`
    if (history === "live") {
      const first = await runtime.launch(await runtime.prepare({ script }), fixture.host)
      await fixture.terminal()
      const run = await runtime.getRun(first.runId)
      expect(run?.status).toBe("failed")
      expect(run?.agents).toHaveLength(1)
      expect(fixture.notifications).toHaveLength(1)
      // Use the actual launched identity for the repeated attempts below.
      await repeatFailure(first.runId)
      return
    }
    expect((await runtime.getRun(runId))?.status).toBe("failed")
    expect(fixture.notifications).toHaveLength(0)
    await repeatFailure(runId)

    async function repeatFailure(id: string) {
      const initialNotifications = fixture.notifications.length
      const initialCalls = fixture.calls()
      for (const attempt of [1, 2]) {
        await Bun.write(path.join(dynamicWorkflowRunsDirectory(tmp.path), id, "journal.jsonl"), "not-json\n")
        const prepared = await runtime.prepare({ script, resumeFromRunId: id, description: "本次恢复。" })
        await runtime.launch(prepared, fixture.host)
        const terminal = await fixture.terminal()
        expect(terminal).toMatchObject({
          runId: id,
          hostSessionID: "ses_owner",
          workflowName: "recover-work",
          description: "本次恢复。",
          status: "failed",
          paused: false,
          agents: [],
          agentCount: 0,
          phases: [],
          currentPhase: null,
          declaredPhases: ["Scan"],
        })
        expect(terminal.error).toBeTruthy()
        expect(terminal.error).not.toBe("old failure")
        expect(terminal.returnValue).toBeUndefined()
        expect(fixture.notifications).toHaveLength(initialNotifications + attempt)
        expect(fixture.notifications.at(-1)?.run.hostSessionID).toBe("ses_owner")
        expect(fixture.notifications.at(-1)?.message).toContain(terminal.error!)
        expect(fixture.calls()).toBe(initialCalls)
        expect(runtime.control({ action: "pause", runId: id }, "ses_owner").ok).toBe(false)
        expect(runtime.control({ action: "kill", runId: id }, "ses_owner").ok).toBe(false)
      }
    }
  }, 60_000)
}

test("foreign resume cannot reset or notify another session's failed history", async () => {
  await using tmp = await tmpdir()
  const saved = historicalRun("wfr_foreign_startup")
  await writeDynamicWorkflowRun(tmp.path, saved)
  await Bun.write(path.join(dynamicWorkflowRunsDirectory(tmp.path), saved.runId, "journal.jsonl"), "not-json\n")
  const runtime = getDynamicWorkflowRuntime(tmp.path)
  const fixture = host(runtime, "ses_other")
  await expect(
    runtime.launch(
      await runtime.prepare({
        script: "return agent('must not run')",
        resumeFromRunId: saved.runId,
      }),
      fixture.host,
    ),
  ).rejects.toThrow("another session")
  expect(await runtime.getRun(saved.runId)).toEqual(saved)
  expect(fixture.notifications).toHaveLength(0)
  expect(fixture.calls()).toBe(0)
  expect(runtime.control({ action: "pause", runId: saved.runId }, "ses_other").ok).toBe(false)
}, 60_000)

for (const hydrated of [false, true]) {
  test(`parse failure is a live attempt while duplicate terminal updates stay silent (hydrated=${hydrated})`, async () => {
    const bus = createDynamicWorkflowProgressBus()
    const store = createDynamicWorkflowProgressStore(bus)
    const notifications: string[] = []
    installDynamicWorkflowNotifications(store, (_run, message) => notifications.push(message))
    if (hydrated) store.hydrate(historicalRun("wfr_parse_startup"))
    expect(notifications).toHaveLength(0)
    const ports: WorkflowPorts = {
      progressEmitter: bus,
      agentRunner: {
        runAgentToResult: async () => { throw new Error("Parse failures must not invoke an agent") },
      },
      taskRegistrar: {
        register: () => ({ runId: "wfr_parse_startup", signal: new AbortController().signal }),
        complete: () => {}, fail: () => {}, kill: () => {}, pendingAction: () => null,
      },
      journalStore: {
        read: async () => [], readOutputTokens: async () => 0,
        append: async () => {}, truncate: async () => {},
      },
      permissionGate: { isAborted: () => false },
      logger: { debug: () => {}, event: () => {} },
      hostFactory: () => ({ handle: createHostHandle(null), cwd: ".", budgetTotal: 100 }),
    }
    for (const attempt of [1, 2]) {
      const result = await runWorkflow({
        script: "export const meta = { name: 'broken' }; return 1",
        workflowName: "saved-workflow",
        description: "恢复失败。",
        runId: "wfr_parse_startup",
        ports,
        host: createHostHandle(null),
        signal: new AbortController().signal,
        cwd: ".",
        budgetTotal: 100,
      })
      expect(result.status).toBe("failed")
      expect(notifications).toHaveLength(attempt)
      expect(notifications.at(-1)).toContain('Workflow "saved-workflow" failed')
      expect(store.get("wfr_parse_startup")).toMatchObject({ agents: [], phases: [], agentCount: 0 })
      bus.emit({ type: "run_done", runId: "wfr_parse_startup", ...result })
      expect(notifications).toHaveLength(attempt)
    }
  })
}

function historicalRun(runId: string): DynamicWorkflowRunProgress {
  return {
    runId,
    hostSessionID: "ses_owner",
    workflowName: "old-workflow",
    description: "Old description",
    status: "failed",
    paused: false,
    phases: [{ title: "Old", status: "done" }],
    declaredPhases: ["Old"],
    currentPhase: null,
    agents: [{ id: 0, status: "done", resultKind: "dead", sessionId: "ses_old_child" }],
    agentCount: 1,
    error: "old failure",
    returnValue: "old result",
    startedAt: 1,
    updatedAt: 2,
  }
}

function host(runtime: ReturnType<typeof getDynamicWorkflowRuntime>, sessionID = "ses_owner") {
  const notifications: Array<{ run: DynamicWorkflowRunProgress; message: string }> = []
  let calls = 0
  let completed = Promise.withResolvers<DynamicWorkflowRunProgress>()
  const taskHost: DynamicWorkflowHost = {
    task: {
      execute: () => {
        calls++
        return Effect.succeed({
          title: "Previous work",
          metadata: {},
          output: "previous result",
          usage: { outputTokens: 1, tokenCount: 1, toolCount: 0, sessionId: "ses_old_child" },
        })
      },
    },
    bridge: {
      promise: <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.runPromise(effect as Effect.Effect<A, E>),
      fork: <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.runFork(effect as Effect.Effect<A, E>),
      run: <A, E, R>(effect: Effect.Effect<A, E, R>) => effect as Effect.Effect<A, E>,
      bind: (fn) => fn,
    },
    context: {
      sessionID: SessionID.make(sessionID),
      messageID: MessageID.ascending(),
      agent: "general",
      abort: new AbortController().signal,
      messages: [],
      metadata: () => Effect.void,
      ask: () => Effect.void,
    },
    sessions: {} as DynamicWorkflowHost["sessions"],
    interactive: true,
    publishUpdated(id) {
      const pending = completed
      void runtime.getRun(id).then((run) => {
        if (run && run.status !== "running") pending.resolve(structuredClone(run))
      })
    },
    notifyFinished(run, message) {
      notifications.push({ run: structuredClone(run), message })
    },
  }
  return {
    host: taskHost,
    notifications,
    calls: () => calls,
    async terminal() {
      const run = await Effect.runPromise(
        awaitWithTimeout(
          Effect.promise(() => completed.promise),
          "workflow did not reach its terminal event",
          "30 seconds",
        ),
      )
      // The engine publishes run_done before its result releases the runtime binding.
      await Promise.resolve()
      completed = Promise.withResolvers<DynamicWorkflowRunProgress>()
      return run
    },
  }
}
