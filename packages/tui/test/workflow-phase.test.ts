import { expect, test } from "bun:test"
import { createEngineContext } from "../../workflow-engine/src/engine/context"
import { makeHooks } from "../../workflow-engine/src/engine/hooks"
import { createHostHandle, type WorkflowPorts } from "../../workflow-engine/src/ports"
import { createProgressBus } from "../src-ccb/workflow/progress/bus"
import { createProgressStoreFromBus } from "../src-ccb/workflow/progress/store"
import { mergePhases } from "../src-ccb/workflow/panel/selectors"

test.each([
  ["running", "done", "ok", "running"],
  ["running", "done", "dead", "running"],
  ["running", "paused", undefined, "paused"],
  ["done", "done", "ok", "done"],
  ["done", "running", undefined, "done"],
  [undefined, "done", "ok", "done"],
  [undefined, "done", "dead", "done"],
  [undefined, "done", "stopped", "done"],
  [undefined, "running", undefined, "running"],
  [undefined, "paused", undefined, "paused"],
] as const)("CCB phase %s with Agent %s/%s stays %s", (actual, status, resultKind, expected) => {
  expect(
    mergePhases({
      declaredPhases: ["verify"],
      phases: actual ? [{ title: "verify", status: actual }] : [],
      agents: [{ id: 0, phase: "verify", status, resultKind }],
    })[0].status,
  ).toBe(expected)
})

test.each([
  ["running", "running"],
  ["done", "done"],
  [undefined, "pending"],
] as const)("empty CCB phase %s stays %s", (actual, expected) => {
  expect(
    mergePhases({
      declaredPhases: ["verify"],
      phases: actual ? [{ title: "verify", status: actual }] : [],
      agents: [],
    })[0].status,
  ).toBe(expected)
})

test.each([
  ["running", "running"],
  ["done", "done"],
  [undefined, "done"],
] as const)("Ink phase %s does not infer completion before its boundary", async (actual, expected) => {
  const { mergePhases } = await import("../src-ink/workflow/selectors")
  expect(
    mergePhases({
      declaredPhases: ["verify"],
      phases: actual ? [{ title: "verify", status: actual }] : [],
      agents: [{ id: 0, phase: "verify", status: "done", resultKind: "ok" }],
    })[0].status,
  ).toBe(expected)
})

test("a phase remains in progress while its next Agent waits for resume", async () => {
  const bus = createProgressBus()
  const store = createProgressStoreFromBus(bus)
  const resumed = Promise.withResolvers<void>()
  const waiting = Promise.withResolvers<void>()
  const started = Promise.withResolvers<void>()
  const finished = Promise.withResolvers<void>()
  const control = { paused: false }
  const host = createHostHandle(null)
  const controller = new AbortController()
  const ports: WorkflowPorts = {
    progressEmitter: bus,
    taskRegistrar: {
      register: () => ({ runId: "pause-phase", signal: controller.signal }),
      complete: () => {},
      fail: () => {},
      kill: () => {},
      pendingAction: () => null,
      waitUntilResumed: async () => {
        if (!control.paused) return
        waiting.resolve()
        await resumed.promise
      },
    },
    agentRunner: {
      runAgentToResult: async (params) => {
        if (params.prompt === "second") {
          started.resolve()
          await finished.promise
        }
        return { kind: "ok", output: params.prompt, usage: { outputTokens: 1 } }
      },
    },
    journalStore: {
      read: async () => [],
      readOutputTokens: async () => 0,
      append: async () => {},
      truncate: async () => {},
    },
    permissionGate: { isAborted: () => false },
    logger: { debug: () => {}, event: () => {} },
    hostFactory: () => ({ handle: host, cwd: process.cwd(), budgetTotal: 100 }),
  }
  const hooks = makeHooks(
    createEngineContext({
      ports,
      host,
      signal: controller.signal,
      runId: "pause-phase",
      workflowName: "pause-phase",
      cwd: process.cwd(),
      budgetTotal: 100,
    }),
    async () => null,
  )
  hooks.phase("verify")
  await hooks.agent("first")
  control.paused = true
  const pending = hooks.agent("second")
  try {
    await waiting.promise
    expect(store.get("pause-phase")?.phases).toEqual([{ title: "verify", status: "running" }])
    expect(mergePhases(store.get("pause-phase")!)).toEqual([{ title: "verify", status: "running", done: 1, total: 1 }])
    control.paused = false
    resumed.resolve()
    await started.promise
    expect(mergePhases(store.get("pause-phase")!)[0]).toEqual({
      title: "verify",
      status: "running",
      done: 1,
      total: 2,
    })
    finished.resolve()
    await pending
    expect(mergePhases(store.get("pause-phase")!)[0].status).toBe("running")
    hooks.phase("report")
    expect(mergePhases(store.get("pause-phase")!)[0]).toEqual({
      title: "verify",
      status: "done",
      done: 2,
      total: 2,
    })
  } finally {
    control.paused = false
    resumed.resolve()
    finished.resolve()
    await pending
  }
})
