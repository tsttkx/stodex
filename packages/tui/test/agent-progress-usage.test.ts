import { expect, test } from 'bun:test'
import { randomUUID } from 'node:crypto'
import {
  createProgressTracker,
  getProgressUpdate,
  updateProgressFromMessage,
} from '../src-claude/tasks/LocalAgentTask/LocalAgentTask'
import type { AssistantMessage } from '../src-claude/types/message'
import { SYNTHETIC_MODEL } from '../src-claude/utils/uiMessages'

function message(usage?: AssistantMessage['message']['usage']): AssistantMessage {
  return {
    type: 'assistant', uuid: randomUUID(),
    message: {
      id: 'response', model: 'test-model', usage,
      content: [{ type: 'tool_use', id: 'call', name: 'Read', input: { file_path: 'README.md' } }],
    },
  }
}

test.each([
  undefined, {}, { input_tokens: 100 }, { output_tokens: 20 },
  { input_tokens: '100', output_tokens: 20 },
  { input_tokens: NaN, output_tokens: 20 },
  { input_tokens: 100, output_tokens: Infinity },
  { input_tokens: -1, output_tokens: 20 },
  { input_tokens: 100, output_tokens: 20, cache_read_input_tokens: '50' },
])('invalid progress usage preserves valid counters and still records activity: %j', usage => {
  const tracker = createProgressTracker()
  updateProgressFromMessage(tracker, message({ input_tokens: 100, output_tokens: 20 }))
  updateProgressFromMessage(tracker, message(usage), () => 'Reading README.md')
  expect(getProgressUpdate(tracker)).toMatchObject({
    toolUseCount: 2, tokenCount: 120,
    lastActivity: { toolName: 'Read', input: { file_path: 'README.md' }, activityDescription: 'Reading README.md' },
  })
})

test('complete progress usage preserves input, cache, and cumulative output accounting', () => {
  const tracker = createProgressTracker()
  updateProgressFromMessage(tracker, message({ input_tokens: 100, output_tokens: 20 }))
  updateProgressFromMessage(tracker, message({
    input_tokens: 200, output_tokens: 30, cache_read_input_tokens: 40, cache_creation_input_tokens: 50,
  }))
  expect(tracker).toMatchObject({ latestInputTokens: 290, cumulativeOutputTokens: 50 })
  expect(getProgressUpdate(tracker).tokenCount).toBe(340)
  updateProgressFromMessage(tracker, message({ input_tokens: 0, output_tokens: 0 }))
  expect(getProgressUpdate(tracker).tokenCount).toBe(50)
})

test('activity without usage remains bounded and ignores non-assistant messages', () => {
  const tracker = createProgressTracker()
  for (let index = 0; index < 8; index++) updateProgressFromMessage(tracker, message())
  updateProgressFromMessage(tracker, { type: 'user', uuid: randomUUID(), message: { content: 'continue' } })
  const progress = getProgressUpdate(tracker)
  expect(progress.toolUseCount).toBe(8)
  expect(progress.tokenCount).toBe(0)
  expect(progress.recentActivities).toHaveLength(5)
  progress.recentActivities?.pop()
  expect(tracker.recentActivities).toHaveLength(5)
})

test('synthetic progress does not overwrite the provider counters', () => {
  const tracker = createProgressTracker()
  updateProgressFromMessage(tracker, message({ input_tokens: 100, output_tokens: 20 }))
  const synthetic = message({ input_tokens: 0, output_tokens: 0 })
  synthetic.message.model = SYNTHETIC_MODEL
  updateProgressFromMessage(tracker, synthetic)
  expect(getProgressUpdate(tracker).tokenCount).toBe(120)
})
