import { afterEach, expect, test } from 'bun:test'
import { randomUUID } from 'node:crypto'
import { clearGrowthBookConfigOverrides, setGrowthBookConfigOverride } from '../src-claude/services/analytics/growthbook'
import { evaluateTimeBasedTrigger } from '../src-claude/services/compact/microCompact'
import type { AssistantMessage } from '../src-claude/types/message'

afterEach(clearGrowthBookConfigOverrides)

function assistant(timestamp?: string): AssistantMessage {
  return { type: 'assistant', uuid: randomUUID(), timestamp, message: { content: [] } }
}

function enableTimeBasedCompaction() {
  setGrowthBookConfigOverride('tengu_slate_heron', { enabled: true, gapThresholdMinutes: 60, keepRecent: 5 })
}

test.each([undefined, '', 'not-a-date'])('missing or invalid assistant timestamp does not trigger compaction: %j', timestamp => {
  enableTimeBasedCompaction()
  expect(evaluateTimeBasedTrigger([assistant(timestamp)], 'repl_main_thread')).toBeNull()
})

test('time-based compaction uses the latest assistant timestamp and requires an explicit main-thread source', () => {
  enableTimeBasedCompaction()
  const old = assistant(new Date(Date.now() - 120 * 60_000).toISOString())
  expect(evaluateTimeBasedTrigger([old], 'repl_main_thread')?.gapMinutes).toBeGreaterThanOrEqual(120)
  expect(evaluateTimeBasedTrigger([old], undefined)).toBeNull()
  expect(evaluateTimeBasedTrigger([old], 'agent')).toBeNull()
  expect(evaluateTimeBasedTrigger([old, assistant()], 'repl_main_thread')).toBeNull()
  expect(evaluateTimeBasedTrigger([old, assistant(new Date().toISOString())], 'repl_main_thread')).toBeNull()
  expect(evaluateTimeBasedTrigger([assistant(new Date(Date.now() + 60_000).toISOString())], 'repl_main_thread')).toBeNull()
})
