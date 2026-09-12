import { expect, test } from 'bun:test'
import { randomUUID } from 'node:crypto'
import type { SpinnerMode } from '../src-claude/components/Spinner/types'
import type { GroupedToolUseMessage, Message } from '../src-claude/types/message'
import {
  createAssistantMessage,
  createToolUseSummaryMessage,
  handleMessageFromStream,
  isNotEmptyMessage,
  isSyntheticMessage,
  type StreamingThinking,
  type StreamingToolUse,
} from '../src-claude/utils/messages'

test('stream transitions preserve thinking and atomically replace partial text with the completed message', () => {
  const stream = createStream()
  stream.send({ type: 'stream_request_start' })
  stream.send({ type: 'stream_event', event: { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '', signature: '' } } })
  stream.send({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'Checking' } } })
  stream.send({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: 'opaque-signature' } } })
  stream.send({ type: 'stream_event', event: { type: 'content_block_start', index: 1, content_block: { type: 'text', text: '', citations: [] } } })
  stream.send({ type: 'stream_event', event: { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: 'Ready' } } })
  expect(stream.state.text).toBe('Ready')
  expect(stream.state.deltas).toEqual(['Checking', 'Ready'])
  expect(stream.state.modes).toEqual(['requesting', 'thinking', 'responding'])

  const completed = createAssistantMessage({ content: [{ type: 'thinking', thinking: 'Checked the source', signature: 'signed' }] })
  stream.send(completed)
  expect(stream.state.thinking?.thinking).toBe('Checked the source')
  expect(stream.state.thinking?.isStreaming).toBe(false)
  expect(stream.state.text).toBeNull()
  expect(stream.state.order.slice(-2)).toEqual(['text-cleared', 'message'])
  expect(stream.state.messages).toEqual([completed])
})

test('parallel tool input fragments remain attached to their content block', () => {
  const stream = createStream()
  for (const index of [0, 1]) {
    stream.send({ type: 'stream_event', event: { type: 'content_block_start', index, content_block: { type: 'tool_use', id: `call-${index}`, name: 'Read', input: {} } } })
  }
  for (const [index, partial_json] of [[0, '{"file_path":'], [1, '{"file_path":"b.ts"}'], [0, '"a.ts"}']] as const) {
    stream.send({ type: 'stream_event', event: { type: 'content_block_delta', index, delta: { type: 'input_json_delta', partial_json } } })
  }
  expect(stream.state.tools.find(tool => tool.index === 0)?.unparsedToolInput).toBe('{"file_path":"a.ts"}')
  expect(stream.state.tools.find(tool => tool.index === 1)?.unparsedToolInput).toBe('{"file_path":"b.ts"}')
  stream.send({ type: 'stream_event', event: { type: 'message_stop' } })
  expect(stream.state.tools).toEqual([])
  expect(stream.state.modes.at(-1)).toBe('tool-use')
})

test('SDK summaries and tombstones do not become visible transcript messages', () => {
  const stream = createStream()
  const message = createAssistantMessage({ content: [{ type: 'text', text: 'Superseded' }] })
  const summary = createToolUseSummaryMessage('Read two files', ['call-0', 'call-1'])
  stream.send(summary)
  stream.send({ type: 'tombstone', message })
  expect(summary.type).toBe('tool_use_summary')
  expect(stream.state.removed).toEqual([message])
  expect(stream.state.messages).toEqual([])
})

test('display groups are nonempty containers rather than synthetic text messages', () => {
  const message: GroupedToolUseMessage = {
    type: 'grouped_tool_use', uuid: randomUUID(), toolName: 'Read', messages: [], results: [],
    displayMessage: createAssistantMessage({ content: [{ type: 'text', text: 'Read files' }] }),
  }
  expect(isSyntheticMessage(message)).toBe(false)
  expect(isNotEmptyMessage(message)).toBe(true)
})

function createStream() {
  const state = {
    text: null as string | null,
    thinking: null as StreamingThinking | null,
    tools: [] as StreamingToolUse[],
    messages: [] as Message[],
    removed: [] as Message[],
    deltas: [] as string[],
    modes: [] as SpinnerMode[],
    order: [] as string[],
  }
  return {
    state,
    send(message: Parameters<typeof handleMessageFromStream>[0]) {
      handleMessageFromStream(message,
        value => { state.messages.push(value); state.order.push('message') },
        value => state.deltas.push(value),
        value => state.modes.push(value),
        update => { state.tools = update(state.tools) },
        value => state.removed.push(value),
        update => { state.thinking = update(state.thinking) },
        undefined,
        update => { state.text = update(state.text); if (state.text === null) state.order.push('text-cleared') },
      )
    },
  }
}
