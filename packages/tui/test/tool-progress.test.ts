import { expect, test } from 'bun:test'
import { randomUUID } from 'node:crypto'
import { filterToolProgressMessages } from '../src-claude/Tool'
import type { ProgressMessage } from '../src-claude/types/message'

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

function progress(data: unknown): ProgressMessage {
  return { type: 'progress', uuid: randomUUID(), data }
}
