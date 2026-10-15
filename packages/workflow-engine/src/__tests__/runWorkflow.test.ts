import { expect, test } from 'bun:test'
import { mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { runWorkflow } from '../engine/runWorkflow.js'
import { agentCallKey, createFileJournalStore } from '../engine/journal.js'
import { createHostHandle, type WorkflowPorts } from '../ports.js'
import type { AgentRunParams, AgentRunResult, ProgressEvent } from '../types.js'
import { WORKFLOW_DIR_NAME } from '../constants.js'

function portsWith(
  runsDir: string,
  results: Map<string, AgentRunResult>,
): WorkflowPorts {
  return {
    agentRunner: {
      runAgentToResult: async (p: AgentRunParams) =>
        results.get(p.prompt) ?? { kind: 'dead' },
    },
    progressEmitter: { emit: () => {} },
    taskRegistrar: {
      register: () => ({ runId: 'r', signal: new AbortController().signal }),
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
}

function portsWithEvents(
  runsDir: string,
  results: Map<string, AgentRunResult>,
): { ports: WorkflowPorts; events: ProgressEvent[] } {
  const events: ProgressEvent[] = []
  return {
    events,
    ports: {
      agentRunner: {
        runAgentToResult: async (p: AgentRunParams) =>
          results.get(p.prompt) ?? { kind: 'dead' },
      },
      progressEmitter: { emit: e => void events.push(e) },
      taskRegistrar: {
        register: () => ({
          runId: 'r',
          signal: new AbortController().signal,
        }),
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
    },
  }
}

test('end-to-end: script returns agent result, status completed', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'wf-run-'))
  try {
    const ports = portsWith(
      dir,
      new Map([
        ['compute', { kind: 'ok', output: '42', usage: { outputTokens: 3 } }],
      ]),
    )
    const result = await runWorkflow({
      script: `export const meta = { name: 't', description: 'd' }\nreturn agent('compute')`,
      runId: 'run-1',
      ports,
      host: createHostHandle(null),
      signal: new AbortController().signal,
      cwd: dir,
      budgetTotal: null,
    })
    expect(result.status).toBe('completed')
    expect(result.returnValue).toBe('42')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('script metadata name takes precedence over the outer workflow title', async () => {
  const { ports, events } = portsWithEvents(tmpdir(), new Map())
  const result = await runWorkflow({
    script: `export const meta = { name: 'check-project', description: '检查项目。' }; return 1`,
    workflowName: 'Outer title',
    runId: 'meta-precedence',
    ports,
    host: createHostHandle(null),
    signal: new AbortController().signal,
    cwd: tmpdir(),
    budgetTotal: 100,
  })
  expect(result.status).toBe('completed')
  expect(events.find(event => event.type === 'run_started')).toMatchObject({
    workflowName: 'check-project',
    meta: { name: 'check-project', description: '检查项目。' },
  })
})

for (const operation of ['read', 'truncate', 'readOutputTokens'] as const) {
  test(`startup ${operation} failure emits one started attempt before its terminal event`, async () => {
    const dir = await mkdtemp(join(tmpdir(), 'wf-startup-'))
    try {
      const { ports, events } = portsWithEvents(dir, new Map())
      let calls = 0
      ports.agentRunner.runAgentToResult = async () => {
        calls++
        return { kind: 'dead' }
      }
      ports.journalStore = {
        ...ports.journalStore,
        [operation]: async () => {
          throw new Error(`${operation} unavailable`)
        },
      }
      const result = await runWorkflow({
        script: `export const meta = { name: 'recover-work', description: 'Original', phases: [{ title: 'Scan' }] }; return agent('must not run')`,
        workflowName: 'Outer title',
        description: '本次恢复。',
        runId: 'run-startup',
        ports,
        host: createHostHandle(null),
        signal: new AbortController().signal,
        cwd: dir,
        budgetTotal: 100,
        resume: true,
        scriptChanged: operation === 'truncate',
      })
      expect(result).toEqual({ status: 'failed', error: `${operation} unavailable` })
      expect(events).toEqual([
        {
          type: 'run_started',
          runId: 'run-startup',
          workflowName: 'recover-work',
          meta: { name: 'recover-work', description: '本次恢复。', phases: [{ title: 'Scan' }] },
        },
        { type: 'run_done', runId: 'run-startup', ...result },
      ])
      expect(calls).toBe(0)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
}

for (const script of ['return ((', "export const meta = { name: 'missing-description' }; return 1"]) {
  test(`startup parse failure still emits one named attempt: ${script}`, async () => {
    const { ports, events } = portsWithEvents(tmpdir(), new Map())
    const result = await runWorkflow({
      script,
      workflowName: 'saved-workflow',
      description: '恢复已有工作流。',
      runId: 'run-invalid-startup',
      ports,
      host: createHostHandle(null),
      signal: new AbortController().signal,
      cwd: tmpdir(),
      budgetTotal: 100,
    })
    expect(result.status).toBe('failed')
    expect(result.error).toBeTruthy()
    expect(events).toEqual([
      {
        type: 'run_started',
        runId: 'run-invalid-startup',
        workflowName: 'saved-workflow',
        meta: { name: 'saved-workflow', description: '恢复已有工作流。' },
      },
      { type: 'run_done', runId: 'run-invalid-startup', ...result },
    ])
  })
}

test('startup parse failure uses the default name when no valid metadata or outer name exists', async () => {
  const { ports, events } = portsWithEvents(tmpdir(), new Map())
  await runWorkflow({
    script: 'return ((',
    runId: 'run-default-startup',
    ports,
    host: createHostHandle(null),
    signal: new AbortController().signal,
    cwd: tmpdir(),
    budgetTotal: 100,
  })
  expect(events[0]).toEqual({
    type: 'run_started', runId: 'run-default-startup', workflowName: 'workflow', meta: null,
  })
  expect(events.map(event => event.type)).toEqual(['run_started', 'run_done'])
})

test('end-to-end: direct terminal agent failure marks the workflow failed', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'wf-run-'))
  try {
    const ports = portsWith(
      dir,
      new Map([
        [
          'synthesize',
          {
            kind: 'dead',
            reason: 'no-structured-output',
            detail: 'Agent completed without output',
          },
        ],
      ]),
    )
    const result = await runWorkflow({
      script: `return agent('synthesize', { label: 'final' })`,
      runId: 'run-empty-final',
      ports,
      host: createHostHandle(null),
      signal: new AbortController().signal,
      cwd: dir,
      budgetTotal: null,
    })
    expect(result.status).toBe('failed')
    expect(result.error).toMatch(/agent "final" failed.*no-structured-output/)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('end-to-end: parallel agent failure remains a nullable item', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'wf-run-'))
  try {
    const ports = portsWith(
      dir,
      new Map([
        ['good', { kind: 'ok', output: 'kept', usage: { outputTokens: 1 } }],
        ['bad', { kind: 'dead', reason: 'no-structured-output' }],
      ]),
    )
    const result = await runWorkflow({
      script: `return parallel([() => agent('good'), () => agent('bad')])`,
      runId: 'run-parallel-dead',
      ports,
      host: createHostHandle(null),
      signal: new AbortController().signal,
      cwd: dir,
      budgetTotal: null,
    })
    expect(result).toEqual({ status: 'completed', returnValue: ['kept', null] })
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('script syntax error → failed', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'wf-run-'))
  try {
    const ports = portsWith(dir, new Map())
    const result = await runWorkflow({
      script: `export const meta = { name: 't', description: 'd' }\nreturn ((`,
      runId: 'run-2',
      ports,
      host: createHostHandle(null),
      signal: new AbortController().signal,
      cwd: dir,
      budgetTotal: null,
    })
    expect(result.status).toBe('failed')
    expect(result.error).toBeTruthy()
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('resume: journal hit skips runner call', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'wf-run-'))
  try {
    let called = 0
    const ports: WorkflowPorts = {
      agentRunner: {
        runAgentToResult: async () => {
          called++
          return { kind: 'ok', output: 'live', usage: { outputTokens: 1 } }
        },
      },
      progressEmitter: { emit: () => {} },
      taskRegistrar: {
        register: () => ({ runId: 'r', signal: new AbortController().signal }),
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
    const key = agentCallKey('compute', { prompt: 'compute' })
    await ports.journalStore.append('run-3', {
      key,
      seq: 0,
      result: { kind: 'ok', output: 'cached', usage: { outputTokens: 1 } },
    })

    const result = await runWorkflow({
      script: `return agent('compute')`,
      runId: 'run-3',
      ports,
      host: createHostHandle(null),
      signal: new AbortController().signal,
      cwd: dir,
      budgetTotal: null,
      resume: true,
    })
    expect(result.status).toBe('completed')
    expect(result.returnValue).toBe('cached')
    expect(called).toBe(0)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('abort → killed', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'wf-run-'))
  try {
    const ports = portsWith(
      dir,
      new Map([['x', { kind: 'ok', output: '1', usage: { outputTokens: 1 } }]]),
    )
    const ac = new AbortController()
    ac.abort()
    const result = await runWorkflow({
      script: `return agent('x')`,
      runId: 'run-4',
      ports,
      host: createHostHandle(null),
      signal: ac.signal,
      cwd: dir,
      budgetTotal: null,
    })
    expect(result.status).toBe('killed')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test.each([
  { sequences: [1], prompts: ['A', 'B', 'C'] },
  { sequences: [2, 0], prompts: ['A', 'B', 'C'] },
  { sequences: [1], prompts: ['same', 'same', 'same'] },
])('resume preserves sparse completed calls %j across completion order', async ({ sequences, prompts }) => {
  const dir = await mkdtemp(join(tmpdir(), 'wf-sparse-resume-'))
  try {
    const calls: string[] = []
    const ports = portsWith(dir, new Map())
    ports.agentRunner.runAgentToResult = async (params) => {
      calls.push(params.prompt)
      return { kind: 'ok', output: `new ${params.prompt}`, usage: { outputTokens: 1 } }
    }
    for (const seq of sequences) {
      await ports.journalStore.append('run-sparse', {
        seq, key: agentCallKey(prompts[seq]!, { prompt: prompts[seq]! }),
        result: { kind: 'ok', output: `saved ${prompts[seq]}`, usage: { outputTokens: 5 } },
      })
    }
    const options = {
      script: 'return parallel(args.map(prompt => () => agent(prompt)))', args: prompts,
      runId: 'run-sparse', ports, host: createHostHandle(null), signal: new AbortController().signal,
      cwd: dir, budgetTotal: 100, resume: true,
    }
    const expected = prompts.map((prompt, seq) => `${sequences.some(saved => saved === seq) ? 'saved' : 'new'} ${prompt}`)
    expect(await runWorkflow(options)).toEqual({ status: 'completed', returnValue: expected })
    expect(calls).toEqual(prompts.filter((_prompt, seq) => !sequences.some(saved => saved === seq)))
    expect(await ports.journalStore.readOutputTokens(options.runId)).toBe(sequences.length * 5 + 3 - sequences.length)
    calls.length = 0
    expect(await runWorkflow(options)).toEqual({ status: 'completed', returnValue: expected })
    expect(calls).toEqual([])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('resume truncates a genuine divergence while an earlier failed call is still retrying', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'wf-divergent-resume-'))
  try {
    const calls: string[] = []
    const release = Promise.withResolvers<void>()
    const ports = portsWith(dir, new Map())
    ports.agentRunner.runAgentToResult = async (params) => {
      calls.push(params.prompt)
      if (params.prompt === 'A') await release.promise
      if (params.prompt === 'new B') release.resolve()
      return { kind: 'ok', output: params.prompt, usage: { outputTokens: 1 } }
    }
    await ports.journalStore.append('run-divergent', {
      seq: 0, key: agentCallKey('A', { prompt: 'A' }), result: { kind: 'dead', usage: { outputTokens: 2 } },
    })
    for (const [seq, prompt] of [[1, 'old B'], [2, 'C']] as const) {
      await ports.journalStore.append('run-divergent', {
        seq, key: agentCallKey(prompt, { prompt }), result: { kind: 'ok', output: prompt, usage: { outputTokens: 5 } },
      })
    }
    const options = {
      script: 'return parallel(["A", "new B", "C"].map(prompt => () => agent(prompt)))',
      runId: 'run-divergent', ports, host: createHostHandle(null), signal: new AbortController().signal,
      cwd: dir, budgetTotal: 100, resume: true,
    }
    expect(await runWorkflow(options)).toEqual({ status: 'completed', returnValue: ['A', 'new B', 'C'] })
    expect(calls).toEqual(['A', 'new B', 'C'])
    expect(await ports.journalStore.readOutputTokens(options.runId)).toBe(15)
    expect(await ports.journalStore.read(options.runId)).toMatchObject([
      { seq: 0, result: { usage: { outputTokens: 3 } } },
      { seq: 1, result: { usage: { outputTokens: 1 } } },
      { seq: 2, result: { usage: { outputTokens: 1 } } },
    ])
    calls.length = 0
    expect(await runWorkflow(options)).toEqual({ status: 'completed', returnValue: ['A', 'new B', 'C'] })
    expect(calls).toEqual([])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('workflow() nesting (one level) shares counts', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'wf-run-'))
  try {
    await mkdir(join(dir, '.stodex', 'workflows'), { recursive: true })
    await writeFile(
      join(dir, '.stodex', 'workflows', 'child.ts'),
      `return agent('child')\n// child workflow`,
    )
    const ports = portsWith(
      dir,
      new Map([
        [
          'child',
          { kind: 'ok', output: 'child-out', usage: { outputTokens: 1 } },
        ],
      ]),
    )
    const result = await runWorkflow({
      script: `return workflow('child')`,
      runId: 'run-5',
      ports,
      host: createHostHandle(null),
      signal: new AbortController().signal,
      cwd: dir,
      budgetTotal: null,
    })
    expect(result.status).toBe('completed')
    expect(result.returnValue).toBe('child-out')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('workflow() ignores the legacy .claude/workflows directory', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'wf-run-'))
  try {
    await mkdir(join(dir, '.claude', 'workflows'), { recursive: true })
    await writeFile(join(dir, '.claude', 'workflows', 'child.ts'), `return agent('child')`)
    const result = await runWorkflow({
      script: `return workflow('child')`,
      runId: 'run-legacy-sub-workflow',
      ports: portsWith(dir, new Map()),
      host: createHostHandle(null),
      signal: new AbortController().signal,
      cwd: dir,
      budgetTotal: null,
    })
    expect(result.status).toBe('failed')
    expect(result.error).toMatch(/not found/i)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('workflow({ scriptPath }) rejects a sub-script outside the project', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'wf-run-boundary-'))
  const outside = await mkdtemp(join(tmpdir(), 'wf-run-outside-'))
  try {
    const scriptPath = join(outside, 'outside.js').replaceAll('\\', '\\\\')
    await writeFile(join(outside, 'outside.js'), `return 'outside'`)
    const result = await runWorkflow({
      script: `return workflow({ scriptPath: "${scriptPath}" })`,
      runId: 'run-sub-boundary',
      ports: portsWith(dir, new Map()),
      host: createHostHandle(null),
      signal: new AbortController().signal,
      cwd: dir,
      budgetTotal: null,
    })
    expect(result.status).toBe('failed')
    expect(result.error).toContain('outside the project')
  } finally {
    await Promise.all([
      rm(dir, { recursive: true, force: true }),
      rm(outside, { recursive: true, force: true }),
    ])
  }
})

test.each(['path', 'name'])('sub-workflow %s cannot escape through a directory link', async (reference) => {
  const dir = await mkdtemp(join(tmpdir(), 'wf-link-boundary-'))
  const outside = await mkdtemp(join(tmpdir(), 'wf-link-outside-'))
  try {
    await writeFile(join(outside, 'child.js'), `return 'OUTSIDE_SCRIPT_EXECUTED'`)
    await mkdir(dirname(join(dir, WORKFLOW_DIR_NAME)), { recursive: true })
    await symlink(outside, join(dir, WORKFLOW_DIR_NAME), process.platform === 'win32' ? 'junction' : 'dir')
    const result = await runWorkflow({
      script: reference === 'name' ? `return workflow('child')`
        : `return workflow({ scriptPath: ${JSON.stringify(join(WORKFLOW_DIR_NAME, 'child.js'))} })`,
      runId: 'run-linked-sub', ports: portsWith(dir, new Map()), host: createHostHandle(null),
      signal: new AbortController().signal, cwd: dir, budgetTotal: null,
    })
    expect(result.status).toBe('failed')
    expect(result.error).toMatch(/outside|not found/)
    await rm(join(dir, WORKFLOW_DIR_NAME), { recursive: true, force: true })
    await mkdir(join(dir, 'scripts'))
    await writeFile(join(dir, 'scripts', 'child.js'), `return 'INSIDE_SCRIPT'`)
    await symlink(join(dir, 'scripts'), join(dir, WORKFLOW_DIR_NAME), process.platform === 'win32' ? 'junction' : 'dir')
    const allowed = await runWorkflow({
      script: reference === 'name' ? `return workflow('child')`
        : `return workflow({ scriptPath: ${JSON.stringify(join(WORKFLOW_DIR_NAME, 'child.js'))} })`,
      runId: 'run-linked-inside', ports: portsWith(dir, new Map()), host: createHostHandle(null),
      signal: new AbortController().signal, cwd: dir, budgetTotal: null,
    })
    expect(allowed.status).toBe('completed')
    expect(allowed.returnValue).toBe('INSIDE_SCRIPT')
  } finally {
    await rm(join(dir, WORKFLOW_DIR_NAME), { recursive: true, force: true })
    await rm(dir, { recursive: true, force: true })
    await rm(outside, { recursive: true, force: true })
  }
})

// ---- boundary and events ----

test('scriptChanged=true → truncate journal and run all live', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'wf-run-'))
  try {
    let called = 0
    const ports: WorkflowPorts = {
      agentRunner: {
        runAgentToResult: async () => {
          called++
          return { kind: 'ok', output: 'live', usage: { outputTokens: 1 } }
        },
      },
      progressEmitter: { emit: () => {} },
      taskRegistrar: {
        register: () => ({ runId: 'r', signal: new AbortController().signal }),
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
    const key = agentCallKey('compute', { prompt: 'compute' })
    await ports.journalStore.append('run-chg', {
      key,
      seq: 0,
      result: { kind: 'ok', output: 'cached', usage: { outputTokens: 1 } },
    })
    const scriptPath = join(dir, 'run-chg', 'script.js')
    await Bun.write(scriptPath, `return agent('compute')`)
    await Bun.write(join(dir, 'run-chg', 'source.sha256'), 'current-source-hash')
    const result = await runWorkflow({
      script: `return agent('compute')`,
      runId: 'run-chg',
      ports,
      host: createHostHandle(null),
      signal: new AbortController().signal,
      cwd: dir,
      budgetTotal: null,
      resume: true,
      scriptChanged: true,
    })
    expect(result.status).toBe('completed')
    expect(result.returnValue).toBe('live')
    expect(called).toBe(1)
    // truncate cleared the old cached journal, live agent appends a new entry
    const final = await ports.journalStore.read('run-chg')
    expect(final).toHaveLength(1)
    expect((final[0]!.result as { output: string }).output).toBe('live')
    expect(await Bun.file(scriptPath).text()).toBe(`return agent('compute')`)
    expect(await Bun.file(join(dir, 'run-chg', 'source.sha256')).text()).toBe('current-source-hash')
    expect(await runWorkflow({
      script: await Bun.file(scriptPath).text(),
      runId: 'run-chg',
      ports,
      host: createHostHandle(null),
      signal: new AbortController().signal,
      cwd: dir,
      budgetTotal: null,
      resume: true,
    })).toEqual({ status: 'completed', returnValue: 'live' })
    expect(called).toBe(1)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('script runtime throw (non-syntax error) → failed', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'wf-run-'))
  try {
    const ports = portsWith(dir, new Map())
    const result = await runWorkflow({
      script: `throw new Error('boom at runtime')`,
      runId: 'run-throw',
      ports,
      host: createHostHandle(null),
      signal: new AbortController().signal,
      cwd: dir,
      budgetTotal: null,
    })
    expect(result.status).toBe('failed')
    expect(result.error).toMatch(/boom/)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('emits run_started (with workflowName) and run_done events', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'wf-run-'))
  try {
    const { ports, events } = portsWithEvents(
      dir,
      new Map([['x', { kind: 'ok', output: '1', usage: { outputTokens: 1 } }]]),
    )
    await runWorkflow({
      script: `return agent('x')`,
      runId: 'run-ev',
      workflowName: 'my-wf',
      ports,
      host: createHostHandle(null),
      signal: new AbortController().signal,
      cwd: dir,
      budgetTotal: null,
    })
    expect(
      events.some(e => e.type === 'run_started' && e.workflowName === 'my-wf'),
    ).toBe(true)
    expect(
      events.some(e => e.type === 'run_done' && e.status === 'completed'),
    ).toBe(true)
    expect(events.filter(event => event.type === 'run_started')).toHaveLength(1)
    expect(events.filter(event => event.type === 'run_done')).toHaveLength(1)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

// Emit phase_done for currentPhase before terminal state: hook.phase only emits the previous phase's done on switch,
// the last phase has no subsequent switch → the UI left panel would show running forever. Verify all three paths re-emit.
test('re-emit phase_done for currentPhase before terminal state (completed path)', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'wf-run-'))
  try {
    const { ports, events } = portsWithEvents(
      dir,
      new Map([['x', { kind: 'ok', output: '1', usage: { outputTokens: 1 } }]]),
    )
    await runWorkflow({
      script: `phase('Review')\nreturn agent('x')`,
      runId: 'run-phase-done',
      ports,
      host: createHostHandle(null),
      signal: new AbortController().signal,
      cwd: dir,
      budgetTotal: null,
    })
    // Both phase_started and phase_done for Review should be present (done from re-emit before terminal)
    expect(
      events.some(e => e.type === 'phase_started' && e.phase === 'Review'),
    ).toBe(true)
    expect(
      events.some(e => e.type === 'phase_done' && e.phase === 'Review'),
    ).toBe(true)
    // Order: phase_done must precede run_done (reducer is order-independent, but the event stream is clearer this way)
    const lastPhaseDone = Math.max(
      0,
      ...events.map((e, i) => (e.type === 'phase_done' ? i : -1)),
    )
    const runDoneIdx = events.findIndex(e => e.type === 'run_done')
    expect(runDoneIdx).toBeGreaterThan(0)
    expect(lastPhaseDone).toBeLessThan(runDoneIdx)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('re-emit phase_done for currentPhase before terminal state (killed path)', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'wf-run-'))
  try {
    const { ports, events } = portsWithEvents(
      dir,
      new Map([['x', { kind: 'ok', output: '1', usage: { outputTokens: 1 } }]]),
    )
    const ac = new AbortController()
    const emit = ports.progressEmitter.emit
    ports.progressEmitter.emit = (event) => {
      emit(event)
      if (event.type === 'phase_started') ac.abort()
    }
    await runWorkflow({
      script: `phase('Run')\nreturn agent('x')`,
      runId: 'run-kill-phase',
      ports,
      host: createHostHandle(null),
      signal: ac.signal,
      cwd: dir,
      budgetTotal: null,
    })
    expect(events.some(e => e.type === 'phase_done' && e.phase === 'Run')).toBe(
      true,
    )
    expect(
      events.some(e => e.type === 'run_done' && e.status === 'killed'),
    ).toBe(true)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('no phase() call → terminal does not re-emit phase_done (currentPhase is null)', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'wf-run-'))
  try {
    const { ports, events } = portsWithEvents(
      dir,
      new Map([['x', { kind: 'ok', output: '1', usage: { outputTokens: 1 } }]]),
    )
    await runWorkflow({
      script: `return agent('x')`,
      runId: 'run-no-phase',
      ports,
      host: createHostHandle(null),
      signal: new AbortController().signal,
      cwd: dir,
      budgetTotal: null,
    })
    // No phase() → currentPhase is null → terminal does not re-emit phase_done
    expect(events.some(e => e.type === 'phase_done')).toBe(false)
    expect(events.some(e => e.type === 'phase_started')).toBe(false)
    expect(
      events.some(e => e.type === 'run_done' && e.status === 'completed'),
    ).toBe(true)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('derives workflowName from meta.name when not passed', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'wf-run-'))
  try {
    const { ports, events } = portsWithEvents(dir, new Map())
    await runWorkflow({
      script: `export const meta = { name: 'from-meta', description: 'd' }\nreturn 1`,
      runId: 'run-meta',
      ports,
      host: createHostHandle(null),
      signal: new AbortController().signal,
      cwd: dir,
      budgetTotal: null,
    })
    expect(
      events.some(
        e => e.type === 'run_started' && e.workflowName === 'from-meta',
      ),
    ).toBe(true)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('budgetTotal exhausted → failed', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'wf-run-'))
  try {
    const ports = portsWith(
      dir,
      new Map([
        ['a', { kind: 'ok', output: '1', usage: { outputTokens: 5 } }],
        ['b', { kind: 'ok', output: '2', usage: { outputTokens: 5 } }],
      ]),
    )
    const result = await runWorkflow({
      script: `await agent('a')\nreturn agent('b')`,
      runId: 'run-budget',
      ports,
      host: createHostHandle(null),
      signal: new AbortController().signal,
      cwd: dir,
      budgetTotal: 5,
    })
    expect(result.status).toBe('failed')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('maxConcurrency passthrough: parallel agents bounded by run-level concurrency slots', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'wf-run-'))
  try {
    let active = 0
    let peak = 0
    const ports: WorkflowPorts = {
      agentRunner: {
        runAgentToResult: async () => {
          active++
          peak = Math.max(peak, active)
          await new Promise(r => {
            setTimeout(r, 8)
          })
          active--
          return { kind: 'ok', output: 'x', usage: { outputTokens: 1 } }
        },
      },
      progressEmitter: { emit: () => {} },
      taskRegistrar: {
        register: () => ({ runId: 'r', signal: new AbortController().signal }),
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
    const result = await runWorkflow({
      script: `return parallel(Array.from({length: 8}, () => () => agent('p')))`,
      runId: 'run-mc',
      ports,
      host: createHostHandle(null),
      signal: new AbortController().signal,
      cwd: dir,
      budgetTotal: null,
      maxConcurrency: 2,
    })
    expect(result.status).toBe('completed')
    expect(peak).toBeLessThanOrEqual(2)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('workflow() references a syntactically broken sub-script → failed', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'wf-run-'))
  try {
    await mkdir(join(dir, '.stodex', 'workflows'), { recursive: true })
    await writeFile(join(dir, '.stodex', 'workflows', 'broken.ts'), `return ((`)
    const ports = portsWith(dir, new Map())
    const result = await runWorkflow({
      script: `return workflow('broken')`,
      runId: 'run-sub-err',
      ports,
      host: createHostHandle(null),
      signal: new AbortController().signal,
      cwd: dir,
      budgetTotal: null,
    })
    expect(result.status).toBe('failed')
    expect(result.error).toMatch(/Sub-workflow|script error/i)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('workflow() references a non-existent name → failed', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'wf-run-'))
  try {
    const ports = portsWith(dir, new Map())
    const result = await runWorkflow({
      script: `return workflow('ghost')`,
      runId: 'run-sub-missing',
      ports,
      host: createHostHandle(null),
      signal: new AbortController().signal,
      cwd: dir,
      budgetTotal: null,
    })
    expect(result.status).toBe('failed')
    expect(result.error).toMatch(/Sub-workflow|not found/i)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
