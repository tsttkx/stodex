import { expect, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { aggregateClaudeCodeStatsForRange } from '../src-claude/utils/stats'

test('transcript statistics reject malformed usage without losing valid session activity', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'stodex-stats-usage-'))
  const previous = process.env.CLAUDE_CONFIG_DIR
  process.env.CLAUDE_CONFIG_DIR = directory
  const timestamp = new Date().toISOString()
  const entries = [
    { model: 'valid-model', usage: { input_tokens: 100, output_tokens: 20, cache_read_input_tokens: 30 } },
    { model: 'valid-model', usage: { input_tokens: 40, output_tokens: 10 } },
    { model: 'valid-model', usage: { input_tokens: '100', output_tokens: 20 } },
    { model: 'valid-model', usage: { input_tokens: -10, output_tokens: 20 } },
    { model: 'valid-model', usage: { input_tokens: 50 } },
    { model: { name: 'invalid-model' }, usage: { input_tokens: 5, output_tokens: 1 } },
  ].map((message, index) => ({
    type: 'assistant', uuid: `00000000-0000-4000-8000-00000000000${index}`, timestamp,
    message: { ...message, id: `response-${index}`, content: [{ type: 'text', text: 'Result' }] },
  }))
  try {
    const partial = { type: 'assistant', uuid: '00000000-0000-4000-8000-000000000099', timestamp }
    await Bun.write(join(directory, 'projects', 'fixture', 'session.jsonl'), [...entries, partial].map(entry => JSON.stringify(entry)).join('\n'))
    const stats = await aggregateClaudeCodeStatsForRange('7d')
    expect(stats.totalSessions).toBe(1)
    expect(stats.totalMessages).toBe(7)
    expect(stats.modelUsage['valid-model']).toMatchObject({ inputTokens: 140, outputTokens: 30, cacheReadInputTokens: 30 })
    expect(stats.modelUsage.unknown).toMatchObject({ inputTokens: 5, outputTokens: 1 })
    expect(stats.modelUsage['[object Object]']).toBeUndefined()
    expect(stats.dailyModelTokens[0]?.tokensByModel).toEqual({ 'valid-model': 170, unknown: 6 })
  } finally {
    if (previous === undefined) delete process.env.CLAUDE_CONFIG_DIR
    else process.env.CLAUDE_CONFIG_DIR = previous
    await rm(directory, { recursive: true, force: true })
  }
})
