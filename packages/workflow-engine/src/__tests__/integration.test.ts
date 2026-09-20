/**
 * Integration test: runs the canonical workflow script (canonical pattern from the Workflow tool definition:
 * pipeline without barrier + parallel barrier + agent(schema) + phase) with a faithful mock adapter.
 * Verifies the engine is semantically compatible with real workflow scripts.
 */
import { expect, test } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { runWorkflow } from "../engine/runWorkflow.js"
import { agentCallKey, createFileJournalStore } from "../engine/journal.js"
import { createHostHandle, type WorkflowPorts } from "../ports.js"
import { createBufferingEmitter } from "../progress/events.js"
import type { AgentRunParams, AgentRunResult, ProgressEvent } from "../types.js"

function canonicalPorts(runsDir: string): {
  ports: WorkflowPorts
  events: ProgressEvent[]
  agentCalls: AgentRunParams[]
} {
  const { emitter, events } = createBufferingEmitter()
  const agentCalls: AgentRunParams[] = []
  const ports: WorkflowPorts = {
    agentRunner: {
      runAgentToResult: async (params: AgentRunParams): Promise<AgentRunResult> => {
        agentCalls.push(params)
        const p = params.prompt
        if (p.startsWith("review-")) {
          return {
            kind: "ok",
            output: { findings: [{ title: `${p}-finding`, file: "a.ts" }] },
            usage: { outputTokens: 5 },
          }
        }
        if (p.startsWith("verify")) {
          return {
            kind: "ok",
            output: { isReal: true },
            usage: { outputTokens: 2 },
          }
        }
        return { kind: "dead" }
      },
    },
    progressEmitter: emitter,
    taskRegistrar: {
      register: () => ({ runId: "r", signal: new AbortController().signal }),
      complete: () => {},
      fail: () => {},
      kill: () => {},
      pendingAction: () => null,
    },
    journalStore: createFileJournalStore(runsDir),
    permissionGate: { isAborted: () => false },
    logger: { debug: () => {}, event: () => {} },
    hostFactory: () => ({
      handle: createHostHandle(null),
      cwd: runsDir,
      budgetTotal: null,
    }),
  }
  return { ports, events, agentCalls }
}

// canonical review pattern (pipeline→parallel→verify→synthesize), verbatim from the Workflow tool definition.
const CANONICAL_REVIEW_SCRIPT = `
export const meta = {
  name: 'review-changes',
  description: 'Review changed files across dimensions, verify each finding',
  phases: [{ title: 'Review' }, { title: 'Verify' }],
}
const DIMENSIONS = [
  { key: 'bugs', prompt: 'review-bugs' },
  { key: 'perf', prompt: 'review-perf' },
]
const FINDINGS_SCHEMA = { type: 'object' }
const VERDICT_SCHEMA = { type: 'object' }

phase('Review')
const results = await pipeline(
  DIMENSIONS,
  d => agent(d.prompt, { label: 'review:' + d.key, phase: 'Review', schema: FINDINGS_SCHEMA }),
  review => parallel(
    review.findings.map(f => () =>
      agent('verify: ' + f.title, { label: 'verify:' + f.file, phase: 'Verify', schema: VERDICT_SCHEMA })
        .then(v => ({ ...f, verdict: v }))
    )
  )
)
const all = results.flat().filter(Boolean)
const confirmed = all.filter(f => f.verdict && f.verdict.isReal)
return { confirmed, total: all.length }
`

test("canonical review script end-to-end compatibility", async () => {
  const dir = await mkdtemp(join(tmpdir(), "wf-int-"))
  try {
    const { ports, events, agentCalls } = canonicalPorts(dir)
    const result = await runWorkflow({
      script: CANONICAL_REVIEW_SCRIPT,
      runId: "int-1",
      ports,
      host: createHostHandle(null),
      signal: new AbortController().signal,
      cwd: dir,
      budgetTotal: null,
    })

    expect(result.status).toBe("completed")
    const ret = result.returnValue as { confirmed: unknown[]; total: number }
    // 2 dimensions × 1 finding, all isReal=true → confirmed=2, total=2
    expect(ret.total).toBe(2)
    expect(ret.confirmed).toHaveLength(2)
    // 2 review agents + 2 verify agents = 4
    expect(agentCalls).toHaveLength(4)
    expect(agentCalls.filter((c) => c.prompt.startsWith("review-"))).toHaveLength(2)
    expect(agentCalls.filter((c) => c.prompt.startsWith("verify"))).toHaveLength(2)
    // progress events: run_started/done + phase Review/Verify + agent started/done
    expect(events.some((e) => e.type === "run_started" && e.workflowName === "review-changes")).toBe(true)
    expect(events.some((e) => e.type === "run_done" && e.status === "completed")).toBe(true)
    // script explicitly calls phase('Review') once; the verify agent's phase:'Verify' is a display label, does not emit phase_started
    expect(events.filter((e) => e.type === "phase_started" && e.phase === "Review")).toHaveLength(1)
    expect(events.filter((e) => e.type === "agent_started")).toHaveLength(4)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test("isolated workflow enforces 1000 agents and reuses its full journal on resume", async () => {
  const dir = await mkdtemp(join(tmpdir(), "wf-cap-"))
  try {
    const fixture = canonicalPorts(dir)
    const options = {
      script: `
        const results = await parallel(Array.from({ length: 1001 }, (_, index) =>
          () => agent('review-' + index)
        ))
        return { completed: results.filter(Boolean).length, rejected: results.filter(r => r === null).length }
      `,
      runId: "int-cap",
      ports: fixture.ports,
      host: createHostHandle(null),
      signal: new AbortController().signal,
      cwd: dir,
      budgetTotal: 10000,
      maxConcurrency: 16,
    }
    expect(await runWorkflow(options)).toEqual({
      status: "completed",
      returnValue: { completed: 1000, rejected: 1 },
    })
    expect(fixture.agentCalls).toHaveLength(1000)
    expect(await fixture.ports.journalStore.read(options.runId)).toHaveLength(1000)

    const resumed = canonicalPorts(dir)
    expect(await runWorkflow({ ...options, ports: resumed.ports, resume: true })).toEqual({
      status: "completed",
      returnValue: { completed: 1000, rejected: 1 },
    })
    expect(resumed.agentCalls).toHaveLength(0)
    expect(resumed.events.filter((event) => event.type === "agent_done")).toHaveLength(1000)
    expect(await resumed.ports.journalStore.read(options.runId)).toHaveLength(1000)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}, 30000)

test("resume divergence retains the cached prefix and concurrent results for the next resume", async () => {
  const dir = await mkdtemp(join(tmpdir(), "wf-diverge-"))
  try {
    const first = canonicalPorts(dir)
    const options = {
      script: `
        await agent('review-prefix')
        return parallel(args.map(prompt => () => agent(prompt)))
      `,
      args: ['review-old'],
      runId: "int-diverge",
      ports: first.ports,
      host: createHostHandle(null),
      signal: new AbortController().signal,
      cwd: dir,
      budgetTotal: 10000,
      maxConcurrency: 16,
    }
    expect((await runWorkflow(options)).status).toBe("completed")
    const second = canonicalPorts(dir)
    const resumed = {
      ...options,
      args: Array.from({ length: 32 }, (_, index) => `review-new-${index}`),
      ports: second.ports,
      resume: true,
    }
    expect((await runWorkflow(resumed)).status).toBe("completed")
    expect(second.agentCalls.map((call) => call.prompt).sort()).toEqual(resumed.args.toSorted())
    expect(await second.ports.journalStore.read(options.runId)).toHaveLength(33)

    const third = canonicalPorts(dir)
    expect((await runWorkflow({ ...resumed, ports: third.ports })).status).toBe("completed")
    expect(third.agentCalls).toHaveLength(0)
    expect(await third.ports.journalStore.read(options.runId)).toHaveLength(33)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test.each([false, true])('divergent resumes preserve the budget across file-store reloads (prefix=%s)', async (prefix) => {
  const dir = await mkdtemp(join(tmpdir(), 'wf-divergent-budget-'))
  try {
    const fixture = canonicalPorts(dir)
    const calls: Array<{ prompt: string; spend: number }> = []
    fixture.ports.agentRunner.runAgentToResult = async (params) => {
      const spend = Math.min(params.prompt === 'prefix' ? 1 : 4, params.maxTokens!)
      calls.push({ prompt: params.prompt, spend })
      return { kind: 'ok', output: params.prompt, usage: { outputTokens: spend } }
    }
    const options = {
      script: `${prefix ? "await agent('prefix', { maxTokens: 1 });" : ''}
        await agent(args.target, { maxTokens: 4 }); return budget.spent()`,
      runId: 'divergent-budget', ports: fixture.ports, host: createHostHandle(null),
      signal: new AbortController().signal, cwd: dir, budgetTotal: 10, maxConcurrency: 1,
    }
    for (const [index, target] of ['first', 'second', 'third'].entries()) {
      fixture.ports.journalStore = createFileJournalStore(dir)
      expect(await runWorkflow({ ...options, args: { target }, resume: index > 0 })).toEqual({
        status: 'completed', returnValue: Math.min(10, (index + 1) * 4 + (prefix ? 1 : 0)),
      })
    }
    expect(calls.filter(call => call.prompt === 'prefix')).toHaveLength(prefix ? 1 : 0)
    expect(calls.reduce((total, call) => total + call.spend, 0)).toBe(10)
    fixture.ports.journalStore = createFileJournalStore(dir)
    // Replaying the final success still works at the cap; new work cannot obtain a fresh budget.
    expect(await runWorkflow({ ...options, args: { target: 'third' }, resume: true })).toEqual({ status: 'completed', returnValue: 10 })
    expect((await runWorkflow({ ...options, args: { target: 'fourth' }, resume: true })).status).toBe('failed')
    expect(await fixture.ports.journalStore.readOutputTokens(options.runId)).toBe(10)
    expect(calls).toHaveLength(prefix ? 4 : 3)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('source changes invalidate results without resetting the same run budget', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'wf-changed-budget-'))
  try {
    const fixture = canonicalPorts(dir)
    const calls: number[] = []
    fixture.ports.agentRunner.runAgentToResult = async (params) => {
      calls.push(params.maxTokens!)
      return { kind: 'ok', output: params.prompt, usage: { outputTokens: params.maxTokens! } }
    }
    const options = {
      runId: 'changed-budget', ports: fixture.ports, host: createHostHandle(null),
      signal: new AbortController().signal, cwd: dir, budgetTotal: 10, maxConcurrency: 1,
    }
    for (const index of [0, 1, 2]) {
      fixture.ports.journalStore = createFileJournalStore(dir)
      expect(await runWorkflow({ ...options, script: `await agent('version-${index}', { maxTokens: 4 }); return budget.spent()`, resume: index > 0, scriptChanged: index > 0 })).toEqual({
        status: 'completed', returnValue: Math.min(10, (index + 1) * 4),
      })
    }
    expect(calls).toEqual([4, 4, 2])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('unreadable resume accounting publishes a failure without dispatching agents', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'wf-invalid-accounting-'))
  try {
    const fixture = canonicalPorts(dir)
    await Bun.write(join(dir, 'corrupt', 'journal.jsonl'), '{"type":"checkpoint","discardedOutputTokens":-1,"entries":[]}\n')
    const result = await runWorkflow({
      script: "return agent('review-new')", runId: 'corrupt', ports: fixture.ports,
      host: createHostHandle(null), signal: new AbortController().signal, cwd: dir, budgetTotal: 10, resume: true,
    })
    expect(result).toEqual({ status: 'failed', error: 'Invalid workflow journal checkpoint' })
    expect(fixture.agentCalls).toEqual([])
    expect(fixture.events.at(-1)).toEqual({ type: 'run_done', runId: 'corrupt', ...result })
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test("explicit resume retries failed agents, retains successful siblings, and persists cumulative usage", async () => {
  const dir = await mkdtemp(join(tmpdir(), "wf-recover-"))
  try {
    const first = canonicalPorts(dir)
    const run = first.ports.agentRunner.runAgentToResult
    first.ports.agentRunner.runAgentToResult = async (params, host) => params.prompt === 'limited'
      ? { kind: 'dead', reason: 'runagent-threw', detail: 'Usage limit reached', usage: { outputTokens: 4 } }
      : run(params, host)
    const options = {
      script: `
        const results = await parallel(['review-first', 'limited', 'review-last'].map(prompt => () => agent(prompt)))
        return { results, spent: budget.spent() }
      `,
      runId: 'int-recover',
      ports: first.ports,
      host: createHostHandle(null),
      signal: new AbortController().signal,
      cwd: dir,
      budgetTotal: 30,
    }
    expect(await runWorkflow(options)).toMatchObject({ status: 'completed', returnValue: { spent: 18 } })
    const resumed = canonicalPorts(dir)
    resumed.ports.agentRunner.runAgentToResult = async (params) => {
      resumed.agentCalls.push(params)
      return { kind: 'ok', output: 'recovered', usage: { outputTokens: 2 } }
    }
    expect(await runWorkflow({ ...options, ports: resumed.ports, resume: true })).toMatchObject({
      status: 'completed',
      returnValue: { results: [expect.any(Object), 'recovered', expect.any(Object)], spent: 20 },
    })
    expect(resumed.agentCalls.map((call) => call.prompt)).toEqual(['limited'])
    const journal = await resumed.ports.journalStore.read(options.runId)
    expect(journal).toHaveLength(3)
    expect(journal[1]?.result).toEqual({ kind: 'ok', output: 'recovered', usage: { outputTokens: 10 } })
    const final = canonicalPorts(dir)
    expect(await runWorkflow({ ...options, ports: final.ports, resume: true })).toMatchObject({
      status: 'completed', returnValue: { spent: 20 },
    })
    expect(final.agentCalls).toHaveLength(0)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('resume reserves the budget for later cached results before retrying an earlier failure', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'wf-resume-budget-'))
  try {
    const fixture = canonicalPorts(dir)
    await fixture.ports.journalStore.append('int-budget', {
      key: agentCallKey('limited', { prompt: 'limited' }), seq: 0,
      result: { kind: 'dead', reason: 'runagent-threw', usage: { outputTokens: 18 } },
    })
    await fixture.ports.journalStore.append('int-budget', {
      key: agentCallKey('cached', { prompt: 'cached' }), seq: 1,
      result: { kind: 'ok', output: 'cached', usage: { outputTokens: 10 } },
    })
    fixture.ports.agentRunner.runAgentToResult = async (params) => {
      fixture.agentCalls.push(params)
      return { kind: 'ok', output: 'recovered', usage: { outputTokens: params.maxTokens! } }
    }
    const options = {
      script: `const a = await agent('limited'); const b = await agent('cached'); return { a, b, spent: budget.spent() }`,
      runId: 'int-budget', ports: fixture.ports, host: createHostHandle(null),
      signal: new AbortController().signal, cwd: dir, budgetTotal: 30, maxConcurrency: 1, resume: true,
    }
    expect(await runWorkflow(options)).toEqual({
      status: 'completed', returnValue: { a: 'recovered', b: 'cached', spent: 30 },
    })
    expect(fixture.agentCalls).toEqual([{ prompt: 'limited', maxTokens: 2 }])
    expect(await runWorkflow(options)).toEqual({
      status: 'completed', returnValue: { a: 'recovered', b: 'cached', spent: 30 },
    })
    expect(fixture.agentCalls).toHaveLength(1)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('repeated failed resumes accumulate consumption and stop dispatching at the run budget', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'wf-resume-exhausted-'))
  try {
    const fixture = canonicalPorts(dir)
    await fixture.ports.journalStore.append('int-exhausted', {
      key: agentCallKey('limited', { prompt: 'limited' }), seq: 0,
      result: { kind: 'dead', reason: 'runagent-threw', usage: { outputTokens: 6 } },
    })
    await fixture.ports.journalStore.append('int-exhausted', {
      key: agentCallKey('cached', { prompt: 'cached' }), seq: 1,
      result: { kind: 'ok', output: 'cached', usage: { outputTokens: 1 } },
    })
    fixture.ports.agentRunner.runAgentToResult = async (params) => {
      fixture.agentCalls.push(params)
      return { kind: 'dead', reason: 'runagent-threw', usage: { outputTokens: 1 } }
    }
    const options = {
      script: `const results = await parallel([() => agent('limited'), () => agent('cached')]); return { results, spent: budget.spent() }`,
      runId: 'int-exhausted', ports: fixture.ports, host: createHostHandle(null),
      signal: new AbortController().signal, cwd: dir, budgetTotal: 10, maxConcurrency: 1, resume: true,
    }
    expect(await runWorkflow(options)).toEqual({
      status: 'completed', returnValue: { results: [null, 'cached'], spent: 9 },
    })
    expect(fixture.agentCalls.map((call) => call.maxTokens)).toEqual([3, 2])
    expect(await runWorkflow(options)).toEqual({
      status: 'completed', returnValue: { results: [null, 'cached'], spent: 10 },
    })
    expect(fixture.agentCalls.map((call) => call.maxTokens)).toEqual([3, 2, 1])
    expect(await runWorkflow(options)).toEqual({
      status: 'completed', returnValue: { results: [null, 'cached'], spent: 10 },
    })
    expect(fixture.agentCalls).toHaveLength(3)
    const journal = await fixture.ports.journalStore.read(options.runId)
    expect(journal).toHaveLength(2)
    expect(journal[0]?.result).toMatchObject({ kind: 'dead', usage: { outputTokens: 9 } })
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('resume preserves explicit stop and skip results without dispatching them', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'wf-resume-stop-'))
  try {
    const fixture = canonicalPorts(dir)
    await fixture.ports.journalStore.append('int-stop', {
      key: agentCallKey('stopped', { prompt: 'stopped' }), seq: 0,
      result: { kind: 'dead', reason: 'stopped', usage: { outputTokens: 4 } },
    })
    await fixture.ports.journalStore.append('int-stop', {
      key: agentCallKey('skipped', { prompt: 'skipped' }), seq: 1,
      result: { kind: 'skipped' },
    })
    expect(await runWorkflow({
      script: `return [await agent('stopped'), await agent('skipped'), budget.spent()]`,
      runId: 'int-stop', ports: fixture.ports, host: createHostHandle(null),
      signal: new AbortController().signal, cwd: dir, budgetTotal: 30, resume: true,
    })).toEqual({ status: 'completed', returnValue: [null, null, 4] })
    expect(fixture.agentCalls).toHaveLength(0)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test("role-first agent call fails the run before dispatch instead of reporting false completion", async () => {
  const dir = await mkdtemp(join(tmpdir(), "wf-int-"))
  try {
    const { ports, events, agentCalls } = canonicalPorts(dir)
    const result = await runWorkflow({
      script: `
        export const meta = { name: 'invalid-agent-call', description: 'Reject a role-first agent call' }
        return agent('general', 'actual task prompt')
      `,
      runId: "int-invalid-agent-call",
      ports,
      host: createHostHandle(null),
      signal: new AbortController().signal,
      cwd: dir,
      budgetTotal: null,
    })

    expect(result.status).toBe("failed")
    expect(result.error).toContain("agent(prompt, { agentType: 'general' })")
    expect(agentCalls).toHaveLength(0)
    expect(events).toContainEqual(
      expect.objectContaining({
        type: "run_done",
        status: "failed",
      }),
    )
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test("loop-until-dry pattern: two consecutive rounds with no new findings converges", async () => {
  const dir = await mkdtemp(join(tmpdir(), "wf-int-"))
  try {
    let round = 0
    const { emitter, events } = createBufferingEmitter()
    const ports: WorkflowPorts = {
      agentRunner: {
        runAgentToResult: async (p: AgentRunParams): Promise<AgentRunResult> => {
          round++
          // rounds 1-2 return findings, round 3+ returns empty → converges
          const found = round <= 2 ? [{ b: round }] : []
          return {
            kind: "ok",
            output: { bugs: found },
            usage: { outputTokens: 1 },
          }
        },
      },
      progressEmitter: emitter,
      taskRegistrar: {
        register: () => ({ runId: "r", signal: new AbortController().signal }),
        complete: () => {},
        fail: () => {},
        kill: () => {},
        pendingAction: () => null,
      },
      journalStore: createFileJournalStore(dir),
      permissionGate: { isAborted: () => false },
      logger: { debug: () => {}, event: () => {} },
      hostFactory: () => ({
        handle: createHostHandle(null),
        cwd: dir,
        budgetTotal: null,
      }),
    }
    const script = `
      const seen = []
      const confirmed = []
      let dry = 0
      while (dry < 2) {
        const found = (await agent('find bugs')).bugs
        const fresh = found.filter(b => !seen.includes(b.b))
        if (fresh.length === 0) { dry++; continue }
        dry = 0
        for (const b of fresh) seen.push(b.b)
        confirmed.push(...fresh)
      }
      return { confirmed }
    `
    const result = await runWorkflow({
      script,
      runId: "int-2",
      ports,
      host: createHostHandle(null),
      signal: new AbortController().signal,
      cwd: dir,
      budgetTotal: null,
    })
    expect(result.status).toBe("completed")
    const ret = result.returnValue as { confirmed: { b: number }[] }
    // round1 finds {b:1}, round2 finds {b:2} (fresh, since seen=[1]), round3 found{b:3}?
    // mock counts by round: round1→{b:1}, round2→{b:2}, round3→[] (found empty)
    // but round2 found=[{b:2}], seen=[1], fresh=[{b:2}] → confirmed=[{b:1},{b:2}], dry=0
    // round3 found=[] → fresh=[] → dry=1; round4 found=[] → dry=2 → exits
    expect(ret.confirmed).toHaveLength(2)
    expect(events.some((e) => e.type === "run_done" && e.status === "completed")).toBe(true)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test("resume compatibility: second run hits journal, agents do not re-run", async () => {
  const dir = await mkdtemp(join(tmpdir(), "wf-int-"))
  try {
    let calls = 0
    const makePorts = (): WorkflowPorts => ({
      agentRunner: {
        runAgentToResult: async () => {
          calls++
          return { kind: "ok", output: "live", usage: { outputTokens: 1 } }
        },
      },
      progressEmitter: { emit: () => {} },
      taskRegistrar: {
        register: () => ({ runId: "r", signal: new AbortController().signal }),
        complete: () => {},
        fail: () => {},
        kill: () => {},
        pendingAction: () => null,
      },
      journalStore: createFileJournalStore(dir),
      permissionGate: { isAborted: () => false },
      logger: { debug: () => {}, event: () => {} },
      hostFactory: () => ({
        handle: createHostHandle(null),
        cwd: dir,
        budgetTotal: null,
      }),
    })
    const script = `
      phase('A')
      const a = await agent('do-a')
      const b = await agent('do-b')
      return { a, b }
    `
    // first run: 2 agents run live
    const first = await runWorkflow({
      script,
      runId: "int-3",
      ports: makePorts(),
      host: createHostHandle(null),
      signal: new AbortController().signal,
      cwd: dir,
      budgetTotal: null,
    })
    expect(first.status).toBe("completed")
    expect(calls).toBe(2)

    // resume same runId: journal hit, no re-run
    calls = 0
    const resumed = await runWorkflow({
      script,
      runId: "int-3",
      ports: makePorts(),
      host: createHostHandle(null),
      signal: new AbortController().signal,
      cwd: dir,
      budgetTotal: null,
      resume: true,
    })
    expect(resumed.status).toBe("completed")
    expect(calls).toBe(0)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
