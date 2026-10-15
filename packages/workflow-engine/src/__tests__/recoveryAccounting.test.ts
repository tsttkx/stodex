import { expect, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { runWorkflow } from '../engine/runWorkflow.js'
import { createFileJournalStore } from '../engine/journal.js'
import { createHostHandle, type WorkflowPorts } from '../ports.js'

test.each(['ok', 'dead'] as const)('overspent %s results remain durable and never grant fresh budget on resume', async (kind) => {
  const directory = await mkdtemp(join(tmpdir(), 'wf-recovery-accounting-'))
  try {
    const limits: Array<number | undefined> = []
    const ports: WorkflowPorts = {
      agentRunner: { runAgentToResult: async (params) => {
        limits.push(params.maxTokens)
        return kind === 'ok'
          ? { kind: 'ok', output: 'finished', usage: { outputTokens: 11 } }
          : { kind: 'dead', reason: 'runagent-threw', usage: { outputTokens: 11 } }
      } },
      journalStore: createFileJournalStore(directory),
      progressEmitter: { emit: () => {} },
      taskRegistrar: {
        register: () => ({ runId: 'recovery', signal: new AbortController().signal }),
        complete: () => {}, fail: () => {}, kill: () => {}, pendingAction: () => null,
      },
      permissionGate: { isAborted: () => false },
      logger: { debug: () => {}, event: () => {} },
      hostFactory: () => ({ handle: createHostHandle(null), cwd: directory, budgetTotal: 10 }),
    }
    const options = {
      ports, cwd: directory, runId: 'recovery', host: createHostHandle(null),
      signal: new AbortController().signal, budgetTotal: 10, maxConcurrency: 1,
      script: 'return agent("work", { maxTokens: 10 })',
    }
    expect((await runWorkflow(options)).status).toBe('failed')
    expect(await ports.journalStore.readOutputTokens('recovery')).toBe(11)
    expect(await ports.journalStore.read('recovery')).toMatchObject([{ seq: 0, result: { kind, usage: { outputTokens: 11 } } }])
    // A completed result can replay even at the cap; no new provider work is allowed.
    expect((await runWorkflow({ ...options, resume: true })).status).toBe(kind === 'ok' ? 'completed' : 'failed')
    expect((await runWorkflow({ ...options, resume: true,
      script: 'await agent("work", { maxTokens: 10 }); return agent("next")',
    })).status).toBe('failed')
    expect(limits).toEqual([10])
    expect(await ports.journalStore.readOutputTokens('recovery')).toBe(11)
  } finally {
    if (!resolve(directory).startsWith(resolve(tmpdir(), 'wf-recovery-accounting-'))) throw new Error('unexpected fixture directory')
    await rm(directory, { recursive: true, force: true })
  }
}, 30_000)
