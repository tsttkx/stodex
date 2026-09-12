import { expect, test } from 'bun:test'
import { randomUUID } from 'node:crypto'
import { filterToolProgressMessages } from '../src-claude/Tool'
import type { ProgressMessage } from '../src-claude/types/message'
import { buildMessageLookups, hasUnresolvedHooksFromLookup } from '../src-claude/utils/uiMessages'

test('tool progress preserves typed and custom payloads while excluding hooks and malformed events', () => {
  const shell = progress({ type: 'bash_progress', output: 'ready', fullOutput: 'ready' })
  const custom = progress({ type: 'project_index', files: 42 })
  const result = filterToolProgressMessages([
    progress(undefined),
    progress(null),
    progress('pending'),
    progress({}),
    progress({ type: 42 }),
    progress({ type: 'hook_progress', hookName: 'PreToolUse' }),
    shell,
    custom,
  ])

  expect(result).toEqual([shell, custom])
  expect(result[0]).toBe(shell)
  expect(result[1]).toBe(custom)
})

test('hook lookups ignore malformed event names and resolve real hook completions', () => {
  const messages = [
    undefined, null, 'pending', 42, {},
    { type: 'hook_progress' },
    { type: 'hook_progress', hookEvent: null },
    { type: 'hook_progress', hookEvent: 42 },
    { type: 'hook_progress', hookEvent: 'PreToolUse' },
    { type: 'project_index', files: 42 },
  ].map(data => ({ ...progress(data), parentToolUseID: 'tool-1' }))
  const lookups = buildMessageLookups(messages, messages)
  expect(lookups.progressMessagesByToolUseID.get('tool-1')).toEqual(messages)
  expect([...lookups.inProgressHookCounts.get('tool-1')!]).toEqual([['PreToolUse', 1]])
  expect(hasUnresolvedHooksFromLookup('tool-1', 'PreToolUse', lookups)).toBe(true)

  const completed = [...messages, {
    type: 'attachment' as const,
    uuid: randomUUID(),
    attachment: {
      type: 'hook_success' as const,
      toolUseID: 'tool-1', hookEvent: 'PreToolUse', hookName: 'guard', content: '',
    },
  }]
  expect(hasUnresolvedHooksFromLookup('tool-1', 'PreToolUse', buildMessageLookups(completed, completed))).toBe(false)
})

function progress(data: unknown): ProgressMessage {
  return { type: 'progress', uuid: randomUUID(), data }
}
