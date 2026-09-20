import { createHash } from 'node:crypto'
import { appendFile, mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { JournalStore } from '../ports.js'
import type { AgentRunParams, JournalEntry } from '../types.js'
import { requireWorkflowRunId } from './paths.js'

/** Canonical parameter string after removing display-only fields. */
function canonicalParams(params: AgentRunParams): string {
  const { label: _label, phase: _phase, ...rest } = params
  const keys = Object.keys(rest).sort()
  const sorted: Record<string, unknown> = {}
  for (const k of keys) sorted[k] = rest[k as keyof typeof rest]
  return JSON.stringify(sorted)
}

/** Determinism key for an agent() call (sha256 of prompt + canonical params). */
export function agentCallKey(prompt: string, params: AgentRunParams): string {
  return createHash('sha256')
    .update(prompt + '\n' + canonicalParams(params))
    .digest('hex')
}

/** File-based JournalStore (jsonl, one directory per run). Pure fs, no core dependencies. */
export function createFileJournalStore(runsDir: string): JournalStore {
  const directoryOf = (runId: string) => join(runsDir, requireWorkflowRunId(runId))
  const pathOf = (runId: string) => join(directoryOf(runId), 'journal.jsonl')
  const writes = new Map<string, Promise<void>>()
  const write = (runId: string, operation: () => Promise<void>) => {
    const pending = (writes.get(runId) ?? Promise.resolve()).then(operation)
    writes.set(runId, pending)
    const clear = () => {
      if (writes.get(runId) === pending) writes.delete(runId)
    }
    void pending.then(clear, clear)
    return pending
  }

  const snapshot = async (runId: string) => {
    const raw = await readFile(pathOf(runId), 'utf-8').catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return ''
      throw error
    })
    const records = raw
      .split('\n')
      .filter(line => line.trim().length > 0)
      .map(line => JSON.parse(line) as
        JournalEntry | { type: 'checkpoint'; discardedOutputTokens: number; entries: JournalEntry[] })
    const checkpoint = records.findLastIndex(record => 'type' in record && record.type === 'checkpoint')
    const record = records[checkpoint]
    const saved = record && 'type' in record ? record : undefined
    if (saved && (
      !Number.isFinite(saved.discardedOutputTokens) || saved.discardedOutputTokens < 0 || !Array.isArray(saved.entries)
    ))
      throw new Error('Invalid workflow journal checkpoint')
    const entries = [
      ...(saved?.entries ?? []),
      ...records.slice(checkpoint + 1).filter((record): record is JournalEntry => !('type' in record)),
    ].map((entry, index) => entry.seq === undefined ? { ...entry, seq: index } : entry)
    const latest = new Map(entries.map((entry, index) => [entry.seq, index]))
    return {
      entries: entries.filter((entry, index) => latest.get(entry.seq) === index).sort((a, b) => a.seq - b.seq),
      discardedOutputTokens: saved?.discardedOutputTokens ?? 0,
    }
  }

  return {
    async read(runId): Promise<JournalEntry[]> {
      return (await snapshot(runId)).entries
    },
    async readOutputTokens(runId) {
      const saved = await snapshot(runId)
      return saved.discardedOutputTokens + outputTokens(saved.entries)
    },
    append(runId, entry) {
      return write(runId, async () => {
        await mkdir(directoryOf(runId), { recursive: true })
        await appendFile(pathOf(runId), JSON.stringify(entry) + '\n', 'utf-8')
      })
    },
    truncate(runId, retained = []) {
      const sequences = new Set(retained.map(entry => entry.seq))
      return write(runId, async () => {
        const saved = await snapshot(runId)
        // Preserve persisted replacements that completed before this rewrite, even if the caller's prefix is older.
        // Replay data and discarded spend commit together, so interruption cannot reset or double-charge the budget.
        const checkpoint = {
          type: 'checkpoint',
          discardedOutputTokens: saved.discardedOutputTokens + outputTokens(
            saved.entries.filter(entry => !sequences.has(entry.seq)),
          ),
          entries: saved.entries.filter(entry => sequences.has(entry.seq)),
        }
        await mkdir(directoryOf(runId), { recursive: true })
        await writeFile(`${pathOf(runId)}.tmp`, JSON.stringify(checkpoint) + '\n', 'utf-8')
        await rename(`${pathOf(runId)}.tmp`, pathOf(runId))
      })
    },
  }
}

function outputTokens(entries: JournalEntry[]) {
  return entries.reduce((total, entry) =>
    total + (entry.result.kind === 'skipped' ? 0 : Math.max(0, entry.result.usage?.outputTokens ?? 0)), 0)
}
