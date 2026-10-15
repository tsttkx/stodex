import { expect, test } from 'bun:test'
import { AgentAdapterRegistry } from '../agentAdapter.js'
import { createEngineContext } from '../engine/context.js'
import { maxConcurrency, Semaphore } from '../engine/concurrency.js'
import { agentCallKey } from '../engine/journal.js'
import { makeHooks, type SubWorkflowRunner } from '../engine/hooks.js'
import { WorkflowError, WorkflowAbortedError } from '../engine/errors.js'
import { BudgetExhaustedError } from '../engine/budget.js'
import { createBufferingEmitter } from '../progress/events.js'
import { createHostHandle, type WorkflowPorts } from '../ports.js'
import type {
  AgentRunParams,
  AgentRunResult,
  JournalEntry,
  ProgressEvent,
} from '../types.js'

test.each([1, 16])('queued calls respect the 1000 agent cap at concurrency %i', async (maxConcurrency) => {
  const calls: string[] = []
  const { hooks, ctx } = buildCtx({ maxConcurrency, runner: async (params) => {
    calls.push(params.prompt)
    return { kind: 'ok', output: params.prompt, usage: { outputTokens: 1 } }
  } })
  const results = await Promise.allSettled(Array.from({ length: 1012 }, (_, index) => hooks.agent(String(index))))
  expect(calls).toHaveLength(1000)
  expect(ctx.resources.agentCountBox.value).toBe(1000)
  expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1000)
  expect(results.filter((result) => result.status === 'rejected')).toHaveLength(12)
  expect(results.filter((result) => result.status === 'rejected').every((result) =>
    result.reason instanceof WorkflowError && result.reason.message.includes('total agent cap (1000)'),
  )).toBe(true)
  expect(ctx.resources.pendingOperations.size).toBe(0)
})

test('resumed journal entries share the total cap with queued live agents', async () => {
  const calls: string[] = []
  const { hooks, ctx } = buildCtx({
    maxConcurrency: 16,
    journal: Array.from({ length: 999 }, (_, seq) => ({
      key: agentCallKey(String(seq), { prompt: String(seq) }),
      seq,
      result: { kind: 'ok', output: String(seq), usage: { outputTokens: 1 } },
    })),
    runner: async (params) => {
      calls.push(params.prompt)
      return { kind: 'ok', output: params.prompt, usage: { outputTokens: 1 } }
    },
  })
  const results = await Promise.allSettled(Array.from({ length: 1001 }, (_, index) => hooks.agent(String(index))))
  expect(calls).toEqual(['999'])
  expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1000)
  expect(results.filter((result) => result.status === 'rejected')).toHaveLength(1)
  expect(ctx.resources.agentCountBox.value).toBe(1000)
  expect(ctx.resources.budget.spent()).toBe(1000)
  expect(ctx.resources.pendingOperations.size).toBe(0)
})

test.each([0, 500, 999])('retrying cached failure %i preserves the 1000 agent run cap', async (failedIndex) => {
  const calls: string[] = []
  const { hooks, ctx } = buildCtx({
    maxConcurrency: 16,
    journal: Array.from({ length: 1000 }, (_, seq) => ({
      key: agentCallKey(String(seq), { prompt: String(seq) }), seq,
      result: seq === failedIndex
        ? { kind: 'dead' as const, usage: { outputTokens: 1 } }
        : { kind: 'ok' as const, output: String(seq), usage: { outputTokens: 1 } },
    })),
    runner: async (params) => {
      calls.push(params.prompt)
      return { kind: 'ok', output: params.prompt, usage: { outputTokens: 1 } }
    },
  })
  const results = await Promise.allSettled(Array.from({ length: 1001 }, (_, index) => hooks.agent(String(index))))
  expect(calls).toEqual([String(failedIndex)])
  expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1000)
  expect(results.filter((result) => result.status === 'rejected')).toHaveLength(1)
  expect(ctx.resources.agentCountBox.value).toBe(1000)
  expect(ctx.resources.budget.spent()).toBe(1001)
  expect(ctx.resources.pendingOperations.size).toBe(0)
})

test('parent and nested workflow agents consume one shared total cap', async () => {
  const calls: string[] = []
  const { hooks, ctx } = buildCtx({ maxConcurrency: 16, runner: async (params) => {
    calls.push(params.prompt)
    return { kind: 'ok', output: params.prompt, usage: { outputTokens: 1 } }
  } })
  const child = makeHooks(ctx, async () => null, 1)
  const results = await Promise.allSettled(Array.from({ length: 1001 }, (_, index) =>
    index % 2 === 0 ? hooks.agent(`parent-${index}`) : child.agent(`child-${index}`),
  ))
  expect(calls.filter((prompt) => prompt.startsWith('parent-'))).toHaveLength(500)
  expect(calls.filter((prompt) => prompt.startsWith('child-'))).toHaveLength(500)
  expect(results.filter((result) => result.status === 'rejected')).toHaveLength(1)
  expect(ctx.resources.agentCountBox.value).toBe(1000)
  expect(ctx.resources.pendingOperations.size).toBe(0)
})

test('parallel and pipeline accept exactly 4096 items without creating agents', async () => {
  const { hooks, ctx } = buildCtx()
  const items = Array.from({ length: 4096 }, (_, index) => index)
  expect(await hooks.parallel(items.map((item) => async () => item))).toEqual(items)
  expect(await hooks.pipeline(items, async (item) => item)).toEqual(items)
  expect(ctx.resources.agentCountBox.value).toBe(0)
})

type CtxOverrides = Partial<{
  agentResults: Map<string, AgentRunResult>
  runner: (params: AgentRunParams) => Promise<AgentRunResult>
  pending: { kind: 'skip' | 'retry' } | null
  journal: JournalEntry[]
  budgetTotal: number | null
  maxConcurrency: number
  signal: AbortSignal
  truncated: string[]
  agentAdapterRegistry: AgentAdapterRegistry
  loggerWarn: (msg: string) => void
  // taskRegistrar agent-level abort binding (agent kill bridge).
  // When provided, buildCtx injects it into ports.taskRegistrar; hooks.agent pushes the closure into adapterCtx.
  registerAgentAbort: (
    runId: string,
    agentId: number,
    ac: AbortController,
  ) => void
  unregisterAgentAbort: (runId: string, agentId: number) => void
}>

function buildCtx(overrides: CtxOverrides = {}): {
  ctx: ReturnType<typeof createEngineContext>
  events: ProgressEvent[]
  hooks: ReturnType<typeof makeHooks>
} {
  const { emitter, events } = createBufferingEmitter()
  const results = overrides.agentResults ?? new Map<string, AgentRunResult>()
  const ports: WorkflowPorts = {
    agentRunner: {
      runAgentToResult: overrides.runner
        ? overrides.runner
        : async (params: AgentRunParams) =>
            results.get(params.prompt) ?? { kind: 'dead' },
    },
    ...(overrides.agentAdapterRegistry
      ? { agentAdapterRegistry: overrides.agentAdapterRegistry }
      : {}),
    progressEmitter: emitter,
    taskRegistrar: {
      register: () => ({ runId: 'r', signal: new AbortController().signal }),
      complete: () => {},
      fail: () => {},
      kill: () => {},
      pendingAction: () => overrides.pending ?? null,
      ...(overrides.registerAgentAbort
        ? { registerAgentAbort: overrides.registerAgentAbort }
        : {}),
      ...(overrides.unregisterAgentAbort
        ? { unregisterAgentAbort: overrides.unregisterAgentAbort }
        : {}),
    },
    journalStore: {
      readOutputTokens: async () => 0,
      read: async () => [],
      append: async () => {},
      truncate: async (id: string) => {
        overrides.truncated?.push(id)
      },
    },
    permissionGate: { isAborted: () => false },
    logger: {
      debug: () => {},
      event: () => {},
      ...(overrides.loggerWarn ? { warn: overrides.loggerWarn } : {}),
    },
    hostFactory: () => ({
      handle: createHostHandle(null),
      cwd: '/tmp',
      budgetTotal: null,
    }),
  }
  const ctx = createEngineContext({
    ports,
    host: createHostHandle(null),
    signal: overrides.signal ?? new AbortController().signal,
    runId: 'r1',
    workflowName: 'w',
    cwd: '/tmp',
    budgetTotal: overrides.budgetTotal ?? null,
    maxConcurrency: overrides.maxConcurrency,
    journal: overrides.journal,
  })
  const noopSub: SubWorkflowRunner = async () => null
  return { ctx, events, hooks: makeHooks(ctx, noopSub) }
}

test('agent returns text result and counts', async () => {
  const { ctx, hooks } = buildCtx({
    agentResults: new Map([
      ['hi', { kind: 'ok', output: 'hello', usage: { outputTokens: 5 } }],
    ]),
  })
  const out = await hooks.agent('hi')
  expect(out).toBe('hello')
  expect(ctx.resources.agentCountBox.value).toBe(1)
})

test('agent skipped → null and not counted', async () => {
  const { hooks } = buildCtx({
    agentResults: new Map([['hi', { kind: 'skipped' }]]),
  })
  expect(await hooks.agent('hi')).toBeNull()
})

test('agent dead → throws after retry', async () => {
  const { hooks } = buildCtx({
    agentResults: new Map([['hi', { kind: 'dead' }]]),
  })
  await expect(hooks.agent('hi')).rejects.toThrow(/agent "#0" failed/)
})

// Retry: dead or non-abort throw both get one retry chance; WorkflowAbortedError (kill) is not retried.
// Retry still fails: dead stays dead; throw degrades to dead and direct agent calls propagate the failure.
test('agent dead → retry once succeeds → ok', async () => {
  let calls = 0
  const { hooks } = buildCtx({
    runner: async () => {
      calls++
      return calls === 1
        ? { kind: 'dead' as const }
        : {
            kind: 'ok' as const,
            output: 'recovered',
            usage: { outputTokens: 5 },
          }
    },
  })
  expect(await hooks.agent('p')).toBe('recovered')
  expect(calls).toBe(2)
})

test('agent retry shares one reservation across failed and successful output', async () => {
  const limits: number[] = []
  let calls = 0
  const { hooks, ctx } = buildCtx({
    budgetTotal: 5,
    maxConcurrency: 1,
    runner: async (params) => {
      limits.push(params.maxTokens!)
      calls++
      return calls === 1
        ? { kind: 'dead' as const, usage: { outputTokens: 3 } }
        : { kind: 'ok' as const, output: 'recovered', usage: { outputTokens: 2 } }
    },
  })
  expect(await hooks.agent('p')).toBe('recovered')
  expect(limits).toEqual([5, 2])
  expect(ctx.resources.budget.spent()).toBe(5)
})

test('agent dead → retry still dead → throws (dead stays dead)', async () => {
  let calls = 0
  const { hooks } = buildCtx({
    runner: async () => {
      calls++
      return { kind: 'dead' as const }
    },
    loggerWarn: () => {},
  })
  await expect(hooks.agent('p')).rejects.toThrow(/agent "#0" failed/)
  expect(calls).toBe(2)
})

test('agent non-abort throw → retry once succeeds → ok', async () => {
  let calls = 0
  const { hooks } = buildCtx({
    runner: async () => {
      calls++
      if (calls === 1) throw new Error('transient network')
      return {
        kind: 'ok' as const,
        output: 'recovered',
        usage: { outputTokens: 3 },
      }
    },
    loggerWarn: () => {},
  })
  expect(await hooks.agent('p')).toBe('recovered')
  expect(calls).toBe(2)
})

test('agent non-abort throw → retry still throws → degrade to dead and throw', async () => {
  let calls = 0
  const { hooks } = buildCtx({
    runner: async () => {
      calls++
      throw new Error('persistent')
    },
    loggerWarn: () => {},
  })
  await expect(hooks.agent('p')).rejects.toThrow(/persistent/)
  expect(calls).toBe(2)
})

test('agent throw WorkflowAbortedError → no retry, rethrow directly (kill does not allow retry)', async () => {
  let calls = 0
  const { hooks } = buildCtx({
    runner: async () => {
      calls++
      throw new WorkflowAbortedError()
    },
  })
  await expect(hooks.agent('p')).rejects.toBeInstanceOf(WorkflowAbortedError)
  expect(calls).toBe(1)
})

test.each(['throw', 'abort'] as const)('failed attempt followed by %s retains usage and child identity without a third call', async (failure) => {
  const limits: number[] = []
  const { hooks, ctx } = buildCtx({
    budgetTotal: 10,
    maxConcurrency: 1,
    runner: async (params) => {
      limits.push(params.maxTokens!)
      if (limits.length === 1) return {
        kind: 'dead', reason: 'no-structured-output', usage: { outputTokens: 3 },
        sessionId: 'child-first', model: 'test-model', tokenCount: 5, toolCount: 1,
      }
      if (failure === 'abort') throw new WorkflowAbortedError()
      throw new Error('retry transport failure')
    },
  })
  await expect(hooks.agent('work')).rejects.toThrow()
  expect(limits).toEqual([10, 7])
  expect(ctx.resources.budget.spent()).toBe(3)
  expect(ctx.journal[0]?.result).toMatchObject({
    kind: 'dead', reason: 'runagent-threw', usage: { outputTokens: 3 },
    sessionId: 'child-first', model: 'test-model', tokenCount: 5, toolCount: 1,
  })
})

test.each(['ok', 'abort'] as const)('journal failure cannot refund known %s usage or dispatch another backend', async (kind) => {
  let calls = 0
  const { hooks, ctx } = buildCtx({
    budgetTotal: 5,
    maxConcurrency: 1,
    runner: async () => {
      calls++
      if (kind === 'abort') throw new WorkflowAbortedError(5)
      return { kind: 'ok', output: 'saved', usage: { outputTokens: 5 } }
    },
  })
  ctx.ports.journalStore.append = async () => { throw new Error('disk full') }
  await expect(hooks.agent('work')).rejects.toThrow('disk full')
  expect(ctx.resources.budget.spent()).toBe(5)
  await expect(hooks.agent('next')).rejects.toBeInstanceOf(BudgetExhaustedError)
  expect(calls).toBe(1)
})

test('parallel overrun accounts actual usage alongside an already reserved sibling', async () => {
  const limits: number[] = []
  const ready = Promise.withResolvers<void>()
  const { hooks, ctx } = buildCtx({
    budgetTotal: 10,
    maxConcurrency: 2,
    runner: async (params) => {
      limits.push(params.maxTokens!)
      if (limits.length === 2) ready.resolve()
      await ready.promise
      return { kind: 'ok', output: params.prompt, usage: { outputTokens: params.prompt === 'over' ? 8 : 5 } }
    },
  })
  expect(await hooks.parallel([() => hooks.agent('over'), () => hooks.agent('normal')])).toEqual([null, 'normal'])
  expect(ctx.resources.budget.spent()).toBe(13)
  expect(ctx.journal).toHaveLength(2)
  await expect(hooks.agent('next')).rejects.toBeInstanceOf(BudgetExhaustedError)
  expect(limits).toEqual([5, 5])
})

test.each([false, true])('interrupted cached retries retain old spend and every new attempt (retry=%s)', async (retry) => {
  const limits: number[] = []
  const { hooks, ctx } = buildCtx({
    budgetTotal: 20,
    maxConcurrency: 1,
    journal: [{
      key: agentCallKey('work', { prompt: 'work' }), seq: 0,
      result: { kind: 'dead', usage: { outputTokens: 4 } },
    }],
    runner: async (params) => {
      limits.push(params.maxTokens!)
      if (retry && limits.length === 1) return { kind: 'dead', usage: { outputTokens: 2 } }
      throw new WorkflowAbortedError(3)
    },
  })
  await expect(hooks.agent('work')).rejects.toBeInstanceOf(WorkflowAbortedError)
  expect(limits).toEqual(retry ? [16, 14] : [16])
  const spent = retry ? 9 : 7
  expect(ctx.resources.budget.spent()).toBe(spent)
  expect(ctx.journal).toMatchObject([{ seq: 0, result: { kind: 'dead', reason: 'runagent-threw', usage: { outputTokens: spent } } }])
  const resumed = buildCtx({
    budgetTotal: 20, maxConcurrency: 1, journal: ctx.journal,
    runner: async (params) => {
      expect(params.maxTokens).toBe(20 - spent)
      return { kind: 'ok', output: 'recovered', usage: { outputTokens: 1 } }
    },
  })
  expect(await resumed.hooks.agent('work')).toBe('recovered')
  expect(resumed.ctx.resources.budget.spent()).toBe(spent + 1)
  expect(resumed.ctx.journal[0]?.result).toMatchObject({ kind: 'ok', usage: { outputTokens: spent + 1 } })
})

test('interrupted overspend is recorded before settlement fails closed', async () => {
  const { hooks, ctx } = buildCtx({
    budgetTotal: 5, maxConcurrency: 1,
    runner: async () => { throw new WorkflowAbortedError(8) },
  })
  await expect(hooks.agent('work')).rejects.toBeInstanceOf(BudgetExhaustedError)
  expect(ctx.resources.budget.spent()).toBe(8)
  expect(ctx.journal[0]?.result).toMatchObject({ kind: 'dead', usage: { outputTokens: 8 } })
  const resumed = buildCtx({ budgetTotal: 5, journal: ctx.journal })
  await expect(resumed.hooks.agent('work')).rejects.toBeInstanceOf(BudgetExhaustedError)
  expect(resumed.ctx.resources.budget.spent()).toBe(8)
})

test('whole-run cancellation after a committed success preserves its replay result', async () => {
  const { hooks, ctx } = buildCtx({
    runner: async () => ({ kind: 'ok', output: 'saved', usage: { outputTokens: 3 } }),
  })
  ctx.ports.taskRegistrar.waitUntilResumed = async () => {
    if (ctx.journal.some(entry => entry.result.kind === 'ok')) throw new WorkflowAbortedError()
  }
  await expect(hooks.agent('work')).rejects.toBeInstanceOf(WorkflowAbortedError)
  expect(ctx.journal[0]?.result).toMatchObject({ kind: 'ok', output: 'saved', usage: { outputTokens: 3 } })
  expect(ctx.resources.budget.spent()).toBe(3)
  const resumed = buildCtx({ journal: ctx.journal })
  expect(await resumed.hooks.agent('work')).toBe('saved')
})

test('explicitly stopped agents remain skipped during resume and retain their spend', async () => {
  const { hooks, ctx } = buildCtx({
    journal: [{
      key: agentCallKey('work', { prompt: 'work' }), seq: 0,
      result: { kind: 'dead', reason: 'stopped', usage: { outputTokens: 7 } },
    }],
  })
  expect(await hooks.agent('work')).toBeNull()
  expect(ctx.resources.budget.spent()).toBe(7)
  expect(ctx.journal[0]?.result).toMatchObject({ kind: 'dead', reason: 'stopped' })
})

test('agent ok → no retry (calls=1, saves a backend round-trip)', async () => {
  let calls = 0
  const { hooks } = buildCtx({
    runner: async () => {
      calls++
      return {
        kind: 'ok' as const,
        output: 'first-try',
        usage: { outputTokens: 1 },
      }
    },
  })
  expect(await hooks.agent('p')).toBe('first-try')
  expect(calls).toBe(1)
})

test('agent skipped → no retry (user actively skips, no retry)', async () => {
  let calls = 0
  const { hooks } = buildCtx({
    runner: async () => {
      calls++
      return { kind: 'skipped' as const }
    },
  })
  expect(await hooks.agent('p')).toBeNull()
  expect(calls).toBe(1)
})

test('agent journal hit does not call runner', async () => {
  let called = 0
  const { emitter } = createBufferingEmitter()
  const ports: WorkflowPorts = {
    agentRunner: {
      runAgentToResult: async () => {
        called++
        return { kind: 'ok', output: 'live', usage: { outputTokens: 1 } }
      },
    },
    progressEmitter: emitter,
    taskRegistrar: {
      register: () => ({ runId: 'r', signal: new AbortController().signal }),
      complete: () => {},
      fail: () => {},
      kill: () => {},
      pendingAction: () => null,
    },
    journalStore: {
      readOutputTokens: async () => 0,
      read: async () => [],
      append: async () => {},
      truncate: async () => {},
    },
    permissionGate: { isAborted: () => false },
    logger: { debug: () => {}, event: () => {} },
    hostFactory: () => ({
      handle: createHostHandle(null),
      cwd: '/tmp',
      budgetTotal: null,
    }),
  }
  const key = agentCallKey('hi', { prompt: 'hi' })
  const ctx = createEngineContext({
    ports,
    host: createHostHandle(null),
    signal: new AbortController().signal,
    runId: 'r1',
    workflowName: 'w',
    cwd: '/tmp',
    budgetTotal: null,
    journal: [
      {
        key,
        seq: 0,
        result: { kind: 'ok', output: 'cached', usage: { outputTokens: 1 } },
      },
    ],
  })
  const hooks = makeHooks(ctx, async () => null)
  expect(await hooks.agent('hi')).toBe('cached')
  expect(called).toBe(0)
})

test('agent exceeding total cap throws', async () => {
  const { hooks, ctx } = buildCtx()
  ctx.resources.agentCountBox.value = 1000
  await expect(hooks.agent('hi')).rejects.toThrow(WorkflowError)
})

test('parallel single item throws → null, others kept', async () => {
  const { hooks } = buildCtx()
  const out = await hooks.parallel([
    async () => 'a',
    async () => {
      throw new Error('x')
    },
    async () => 'c',
  ])
  expect(out).toEqual(['a', null, 'c'])
})

test('parallel agent failure → null, other agent results kept', async () => {
  const { hooks } = buildCtx({
    agentResults: new Map([
      ['a', { kind: 'ok', output: 'a', usage: { outputTokens: 1 } }],
      ['b', { kind: 'dead', reason: 'no-structured-output' }],
    ]),
  })
  const out = await hooks.parallel([
    () => hooks.agent('a'),
    () => hooks.agent('b'),
  ])
  expect(out).toEqual(['a', null])
})

test('parallel single item throws → logger.warn records the failure reason', async () => {
  const warns: string[] = []
  const { hooks } = buildCtx({ loggerWarn: msg => warns.push(msg) })
  await hooks.parallel([
    async () => 'a',
    async () => {
      throw new Error('boom-x')
    },
    async () => 'c',
  ])
  expect(warns.length).toBe(1)
  expect(warns[0]).toMatch(/boom-x/)
})

test('pipeline chains stage by stage, stage throws → null', async () => {
  const { hooks } = buildCtx()
  const out = await hooks.pipeline(
    [1, 2],
    n => Promise.resolve((n as number) + 1),
    m => Promise.resolve((m as number) * 10),
  )
  expect(out).toEqual([20, 30])
  const out2 = await hooks.pipeline(
    [1],
    () => Promise.reject(new Error('boom')),
    m => Promise.resolve(m),
  )
  expect(out2).toEqual([null])
})

test('pipeline stage throws → logger.warn records the failure reason', async () => {
  const warns: string[] = []
  const { hooks } = buildCtx({ loggerWarn: msg => warns.push(msg) })
  await hooks.pipeline(
    [1],
    () => Promise.reject(new Error('stage-boom')),
    m => Promise.resolve(m),
  )
  expect(warns.length).toBe(1)
  expect(warns[0]).toMatch(/stage-boom/)
})

test('pipeline over 4096 throws', async () => {
  const { hooks } = buildCtx()
  await expect(
    hooks.pipeline(Array(4097), () => Promise.resolve(1)),
  ).rejects.toThrow(WorkflowError)
})

test('phase switch emits phase_started/done; log emits log', () => {
  const { hooks, events } = buildCtx()
  hooks.phase('A')
  hooks.log('hello')
  hooks.phase('B')
  expect(events.some(e => e.type === 'phase_started' && e.phase === 'A')).toBe(
    true,
  )
  expect(events.some(e => e.type === 'phase_done' && e.phase === 'A')).toBe(
    true,
  )
  expect(events.some(e => e.type === 'log' && e.message === 'hello')).toBe(true)
  expect(events.some(e => e.type === 'phase_started' && e.phase === 'B')).toBe(
    true,
  )
})

// ---- boundary and error paths ----

test('agent dead also counts in agentCountBox', async () => {
  const { hooks, ctx } = buildCtx({
    agentResults: new Map([['x', { kind: 'dead' }]]),
  })
  await expect(hooks.agent('x')).rejects.toThrow()
  expect(ctx.resources.agentCountBox.value).toBe(1)
})

test('agent pendingAction=skip → null, does not call runner, not counted', async () => {
  let called = 0
  const { hooks, ctx } = buildCtx({
    pending: { kind: 'skip' },
    runner: async () => {
      called++
      return { kind: 'ok', output: 'x', usage: { outputTokens: 1 } }
    },
  })
  expect(await hooks.agent('x')).toBeNull()
  expect(called).toBe(0)
  expect(ctx.resources.agentCountBox.value).toBe(0)
})

test('agent journal key diverges → invalidate and truncate', async () => {
  const truncated: string[] = []
  const { hooks, ctx } = buildCtx({
    runner: async () => ({
      kind: 'ok',
      output: 'live',
      usage: { outputTokens: 1 },
    }),
    journal: [
      {
        key: 'stale-key',
        seq: 0,
        result: { kind: 'ok', output: 'old', usage: { outputTokens: 1 } },
      },
    ],
    truncated,
  })
  const out = await hooks.agent('different-prompt')
  expect(out).toBe('live')
  expect(truncated).toContain('r1')
  expect(ctx.journalInvalidated).toBe(true)
})

test('agent throws when budget exhausted', async () => {
  const { hooks, ctx } = buildCtx({
    budgetTotal: 10,
    runner: async () => ({
      kind: 'ok',
      output: 'x',
      usage: { outputTokens: 1 },
    }),
  })
  ctx.resources.budget.addOutputTokens(10)
  await expect(hooks.agent('x')).rejects.toThrow()
})

test('parallel agents reserve one shared hard cap and receive bounded maxTokens', async () => {
  const limits: number[] = []
  const { hooks, ctx } = buildCtx({
    budgetTotal: 10,
    maxConcurrency: 2,
    runner: async (params) => {
      limits.push(params.maxTokens!)
      return {
        kind: 'ok',
        output: 'x',
        usage: { outputTokens: params.maxTokens! },
      }
    },
  })
  const results = await hooks.parallel([
    () => hooks.agent('a'),
    () => hooks.agent('b'),
    () => hooks.agent('c'),
    () => hooks.agent('d'),
  ])
  expect(limits).toEqual([5, 5])
  expect(results.filter((result) => result === 'x')).toHaveLength(2)
  expect(results.filter((result) => result === null)).toHaveLength(2)
  expect(ctx.resources.budget.spent()).toBe(10)
})

test('failed agent releases its reservation for the next agent', async () => {
  const limits: number[] = []
  const { hooks, ctx } = buildCtx({
    budgetTotal: 10,
    maxConcurrency: 1,
    runner: async (params) => {
      limits.push(params.maxTokens!)
      return params.prompt === 'fail'
        ? { kind: 'dead' }
        : { kind: 'ok', output: 'ok', usage: { outputTokens: params.maxTokens! } }
    },
  })
  await expect(hooks.agent('fail')).rejects.toThrow()
  expect(await hooks.agent('ok')).toBe('ok')
  expect(limits).toEqual([10, 10, 10])
  expect(ctx.resources.budget.spent()).toBe(10)
})

test('journal replay charges cached output before reserving live work', async () => {
  const liveLimits: number[] = []
  const cached: AgentRunResult = { kind: 'ok', output: 'cached', usage: { outputTokens: 6 } }
  const { hooks, ctx } = buildCtx({
    budgetTotal: 10,
    maxConcurrency: 1,
    journal: [{ key: agentCallKey('cached', { prompt: 'cached' }), seq: 0, result: cached }],
    runner: async (params) => {
      liveLimits.push(params.maxTokens!)
      return { kind: 'ok', output: 'live', usage: { outputTokens: params.maxTokens! } }
    },
  })
  expect(await hooks.agent('cached')).toBe('cached')
  expect(await hooks.agent('live')).toBe('live')
  expect(liveLimits).toEqual([4])
  expect(ctx.resources.budget.spent()).toBe(10)
})

test('agent signal aborted → WorkflowAbortedError', async () => {
  const ac = new AbortController()
  ac.abort()
  const { hooks } = buildCtx({
    signal: ac.signal,
    runner: async () => ({
      kind: 'ok',
      output: 'x',
      usage: { outputTokens: 1 },
    }),
  })
  await expect(hooks.agent('x')).rejects.toThrow(WorkflowAbortedError)
})

test('parallel over 4096 items throws', async () => {
  const { hooks } = buildCtx()
  await expect(
    hooks.parallel(Array.from({ length: 4097 }, () => async () => 1)),
  ).rejects.toThrow(WorkflowError)
})

test('workflow() nesting beyond one level throws', async () => {
  const { ctx } = buildCtx()
  const hooks = makeHooks(ctx, async () => null, 1)
  await expect(hooks.workflow('child')).rejects.toThrow(WorkflowError)
})

test('agent concurrency bounded by semaphore (does not exceed maxConcurrency)', async () => {
  let active = 0
  let peak = 0
  const { hooks } = buildCtx({
    runner: async () => {
      active++
      peak = Math.max(peak, active)
      await new Promise(r => {
        setTimeout(r, 5)
      })
      active--
      return { kind: 'ok', output: 'x', usage: { outputTokens: 1 } }
    },
  })
  await hooks.parallel(Array.from({ length: 32 }, () => () => hooks.agent('p')))
  expect(peak).toBeLessThanOrEqual(maxConcurrency())
})

test('agentAdapterRegistry takes priority over agentRunner (dispatched to adapter by route)', async () => {
  const called: string[] = []
  const registry = new AgentAdapterRegistry()
    .register({
      id: 'ad',
      capabilities: { structuredOutput: true },
      async run() {
        called.push('adapter')
        return {
          kind: 'ok',
          output: 'from-adapter',
          usage: { outputTokens: 1 },
        }
      },
    })
    .default('ad')
  const { hooks } = buildCtx({
    agentAdapterRegistry: registry,
    runner: async () => {
      called.push('runner')
      return { kind: 'ok', output: 'from-runner', usage: { outputTokens: 1 } }
    },
  })
  expect(await hooks.agent('x')).toBe('from-adapter')
  expect(called).toEqual(['adapter'])
})

test('agentAdapterRegistry resolve throws → agent rethrows (workflow failed)', async () => {
  const registry = new AgentAdapterRegistry().default('missing') // not registered
  const { hooks } = buildCtx({
    agentAdapterRegistry: registry,
    runner: async () => ({
      kind: 'ok',
      output: 'x',
      usage: { outputTokens: 1 },
    }),
  })
  await expect(hooks.agent('x')).rejects.toThrow()
})

// service.kill(runId, agentId) bridge: hooks.agent must inject taskRegistrar's
// registerAgentAbort/unregisterAgentAbort into adapterCtx (bound to the current runId).
// The backend puts the agentAbort controller into a Map based on this; service.kill aborts precisely by agentId.
test('agentAdapter ctx injects registerAgentAbort/unregisterAgentAbort (bound to runId, forwards to taskRegistrar)', async () => {
  const registered: Array<{
    runId: string
    agentId: number
    controller: AbortController
  }> = []
  const unregistered: Array<{ runId: string; agentId: number }> = []
  // capture the ctx hooks pass to the adapter (verify register/unregister are injected and bound to runId)
  let capturedCtx: {
    registerAgentAbort?: (id: number, ac: AbortController) => void
    unregisterAgentAbort?: (id: number) => void
    agentId: number
    runId: string
  } | null = null
  const registry = new AgentAdapterRegistry()
    .register({
      id: 'ad',
      capabilities: { structuredOutput: true },
      async run(_params, ctx) {
        capturedCtx = ctx
        return { kind: 'ok', output: 'x', usage: { outputTokens: 1 } }
      },
    })
    .default('ad')
  const { hooks } = buildCtx({
    agentAdapterRegistry: registry,
    registerAgentAbort: (runId, agentId, controller) =>
      registered.push({ runId, agentId, controller }),
    unregisterAgentAbort: (runId, agentId) =>
      unregistered.push({ runId, agentId }),
  })
  await hooks.agent('x')
  // ctx contains register/unregister (closure bound to runId='r1')
  expect(capturedCtx).not.toBeNull()
  expect(typeof capturedCtx!.registerAgentAbort).toBe('function')
  expect(typeof capturedCtx!.unregisterAgentAbort).toBe('function')
  // simulate backend call: the injected closure forwards (agentId, controller) to taskRegistrar,
  // and auto-fills runId='r1' (backend does not need to know runId)
  const ac = new AbortController()
  capturedCtx!.registerAgentAbort!(7, ac)
  capturedCtx!.unregisterAgentAbort!(7)
  expect(registered).toEqual([{ runId: 'r1', agentId: 7, controller: ac }])
  expect(unregistered).toEqual([{ runId: 'r1', agentId: 7 }])
})

test('taskRegistrar does not provide registerAgentAbort → adapterCtx also lacks it (hooks do not error)', async () => {
  // without registerAgentAbort/unregisterAgentAbort overrides → buildCtx does not inject taskRegistrar either
  // hooks skip via optional chaining; adapterCtx lacks these two fields
  let capturedCtx: object | null = null
  const registry = new AgentAdapterRegistry()
    .register({
      id: 'ad',
      capabilities: { structuredOutput: true },
      async run(_params, ctx) {
        capturedCtx = ctx
        return { kind: 'ok', output: 'x', usage: { outputTokens: 1 } }
      },
    })
    .default('ad')
  const { hooks } = buildCtx({ agentAdapterRegistry: registry })
  await hooks.agent('x')
  expect(capturedCtx).not.toBeNull()
  expect(
    (capturedCtx! as Record<string, unknown>).registerAgentAbort,
  ).toBeUndefined()
})
