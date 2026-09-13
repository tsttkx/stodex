import { afterEach, expect, test } from 'bun:test'
import { randomUUID } from 'node:crypto'
import type { ProgressMessage } from '../src-claude/types/message'
import { createAssistantMessage, createUserMessage } from '../src-claude/utils/messages'
import { normalizeMessage } from '../src-claude/utils/queryHelpers'

const remote = process.env.CLAUDE_CODE_REMOTE
const container = process.env.CLAUDE_CODE_CONTAINER_ID

afterEach(() => {
  if (remote === undefined) delete process.env.CLAUDE_CODE_REMOTE
  else process.env.CLAUDE_CODE_REMOTE = remote
  if (container === undefined) delete process.env.CLAUDE_CODE_CONTAINER_ID
  else process.env.CLAUDE_CODE_CONTAINER_ID = container
})

function progress(data: unknown, parentToolUseID: unknown = randomUUID(), toolUseID: unknown = randomUUID()): ProgressMessage {
  return { type: 'progress', uuid: randomUUID(), data, parentToolUseID, toolUseID }
}

test.each(['agent_progress', 'skill_progress'])('%s preserves child assistant block order and parent association', type => {
  const child = createAssistantMessage({ content: [
    { type: 'text', text: 'First', citations: [] },
    { type: 'text', text: 'Second', citations: [] },
  ] })
  const message = progress({ type, message: child }, 'parent')
  const normalized = [...normalizeMessage(message)]
  expect(normalized).toHaveLength(2)
  expect(normalized[0]).toMatchObject({ type: 'assistant', parent_tool_use_id: 'parent', message: { content: [{ type: 'text', text: 'First' }] } })
  expect(normalized[1]).toMatchObject({ type: 'assistant', parent_tool_use_id: 'parent', message: { content: [{ type: 'text', text: 'Second' }] } })
  expect(normalized[0]?.uuid).not.toBe(normalized[1]?.uuid)
  expect([...normalizeMessage(message)]).toEqual(normalized)
})

test.each(['agent_progress', 'skill_progress'])('%s preserves child user results and MCP metadata', type => {
  const child = createUserMessage({
    content: [{ type: 'tool_result', tool_use_id: 'read', content: 'Read complete' }],
    toolUseResult: { files: 1 },
    mcpMeta: { _meta: { source: 'test' }, structuredContent: { count: 1 } },
    isMeta: true,
  })
  expect([...normalizeMessage(progress({ type, message: child }, 'parent'))]).toMatchObject([{
    type: 'user', parent_tool_use_id: 'parent', isSynthetic: true,
    tool_use_result: { content: { files: 1 }, _meta: { source: 'test' }, structuredContent: { count: 1 } },
    message: { content: [{ type: 'tool_result', tool_use_id: 'read', content: 'Read complete' }] },
  }])
})

test('string user messages and empty assistant messages retain normalization behavior', () => {
  expect([...normalizeMessage(progress({ type: 'agent_progress', message: createUserMessage({ content: 'Continue' }) }))]).toMatchObject([
    { type: 'user', message: { content: [{ type: 'text', text: 'Continue' }] } },
  ])
  expect([...normalizeMessage(progress({ type: 'agent_progress', message: createAssistantMessage({ content: ' ' }) }))]).toEqual([])
})

test.each([undefined, null, [], 1, 'progress', {}, { type: 'other' }, { type: 'agent_progress' }, { type: 'skill_progress', message: null }].map(data => ({ data })))('unknown progress payload is safely ignored: %j', entry => {
  expect([...normalizeMessage(progress(entry.data))]).toEqual([])
})

test.each([
  {}, { type: 'system' }, { type: 'assistant', message: { content: [] } },
  { type: 'assistant', uuid: randomUUID(), message: null },
  { type: 'assistant', uuid: randomUUID(), message: { content: 'invalid' } },
  { type: 'user', uuid: randomUUID(), message: { content: [null] } },
  { type: 'assistant', uuid: randomUUID(), message: { content: [{ type: 'text', text: 4 }] } },
  { type: 'user', uuid: randomUUID(), message: { content: [] }, imagePasteIds: [null] },
])('malformed nested progress message does not enter normalization: %j', message => {
  expect([...normalizeMessage(progress({ type: 'agent_progress', message }))]).toEqual([])
})

test.each(['bash_progress', 'powershell_progress'])('%s keeps remote reporting and parent-level throttling', type => {
  delete process.env.CLAUDE_CODE_REMOTE
  delete process.env.CLAUDE_CODE_CONTAINER_ID
  const parent = randomUUID()
  const data = { type, elapsedTimeSeconds: 32, taskId: 'background-task' }
  expect([...normalizeMessage(progress(data, parent))]).toEqual([])
  process.env.CLAUDE_CODE_REMOTE = '1'
  const first = [...normalizeMessage(progress(data, parent, 'first'))]
  expect(first).toMatchObject([{
    type: 'tool_progress', tool_use_id: 'first', parent_tool_use_id: parent,
    tool_name: type === 'bash_progress' ? 'Bash' : 'PowerShell', elapsed_time_seconds: 32, task_id: 'background-task',
  }])
  expect([...normalizeMessage(progress(data, parent, 'second'))]).toEqual([])
  expect([...normalizeMessage(progress(data, randomUUID(), 'independent'))]).toHaveLength(1)
})

test.each([
  { elapsedTimeSeconds: '3' }, { elapsedTimeSeconds: NaN }, { elapsedTimeSeconds: Infinity }, { taskId: {} },
])('malformed shell metadata does not consume a valid progress update: %j', metadata => {
  process.env.CLAUDE_CODE_REMOTE = '1'
  const parent = randomUUID()
  expect([...normalizeMessage(progress({ type: 'bash_progress', ...metadata }, parent))]).toEqual([])
  expect([...normalizeMessage(progress({ type: 'bash_progress', elapsedTimeSeconds: 3 }, parent))]).toHaveLength(1)
})

test('missing optional shell metadata remains valid, while malformed parent and tool IDs are ignored', () => {
  process.env.CLAUDE_CODE_CONTAINER_ID = 'container'
  const data = { type: 'bash_progress' }
  expect([...normalizeMessage(progress(data))]).toHaveLength(1)
  expect([...normalizeMessage(progress(data, null))]).toEqual([])
  expect([...normalizeMessage(progress(data, 'parent', {}))]).toEqual([])
})
