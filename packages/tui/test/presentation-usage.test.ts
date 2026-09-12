import { expect, test } from 'bun:test'
import type { AssistantMessage } from '../src-claude/types/message'
import {
  getTokenCountFromUsage,
  getTokenUsage,
  tokenCountFromLastAPIResponse,
  messageTokenCountFromLastAPIResponse,
  finalContextTokensFromLastResponse,
  getCurrentUsage,
} from '../src-claude/utils/tokens'
import { SYNTHETIC_MODEL, SYNTHETIC_MESSAGES } from '../src-claude/utils/messages'

function message(usage?: AssistantMessage['message']['usage']): AssistantMessage {
  return {
    type: 'assistant',
    uuid: '00000000-0000-4000-8000-000000000001',
    message: { id: 'response', model: 'test-model', content: [{ type: 'text', text: 'Result' }], usage },
  }
}

test('presentation token totals tolerate absent usage and retain valid provider counters', () => {
  expect(getTokenCountFromUsage(undefined)).toBe(0)
  expect(getTokenCountFromUsage({})).toBe(0)
  expect(getTokenCountFromUsage({ input_tokens: 100, output_tokens: 20 })).toBe(120)
  expect(getTokenCountFromUsage({ input_tokens: 100, output_tokens: 20, cache_read_input_tokens: 30, cache_creation_input_tokens: 40 })).toBe(190)
  expect(getTokenCountFromUsage({ input_tokens: 0, output_tokens: 0 })).toBe(0)
  expect(getTokenCountFromUsage({ input_tokens: '100', output_tokens: 20, cache_read_input_tokens: NaN })).toBe(20)
  expect(getTokenCountFromUsage({ input_tokens: -1, output_tokens: Infinity })).toBe(0)
})

test.each([undefined, {}, { input_tokens: 100 }, { input_tokens: '100', output_tokens: 20 },
  { input_tokens: NaN, output_tokens: 20 }, { input_tokens: 100, output_tokens: Infinity },
  { input_tokens: -1, output_tokens: 20 }, { input_tokens: 100, output_tokens: 20, cache_read_input_tokens: '50' },
])('incomplete or invalid usage does not replace the last valid response: %j', usage => {
  expect(getTokenUsage(message(usage))).toBeUndefined()
  const messages = [message({ input_tokens: 100, output_tokens: 20 }), message(usage)]
  expect(tokenCountFromLastAPIResponse(messages)).toBe(120)
  expect(messageTokenCountFromLastAPIResponse(messages)).toBe(20)
  expect(getCurrentUsage(messages)).toEqual({ input_tokens: 100, output_tokens: 20, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 })
})

test('normalizing usage preserves provider iteration data without changing the source', () => {
  const usage = Object.freeze({
    input_tokens: 100, output_tokens: 20,
    iterations: [{ input_tokens: 30, output_tokens: 5 }, { input_tokens: 50, output_tokens: 10 }],
  })
  expect(getTokenUsage(message(usage))).toEqual({ ...usage, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 })
  expect(finalContextTokensFromLastResponse([message(usage)])).toBe(60)
  expect(Object.keys(usage)).toEqual(['input_tokens', 'output_tokens', 'iterations'])
})

test('synthetic messages cannot replace provider usage', () => {
  const real = message({ input_tokens: 100, output_tokens: 20 })
  const synthetic = { ...real, message: { ...real.message, model: SYNTHETIC_MODEL } }
  expect(getTokenUsage(synthetic)).toBeUndefined()
  for (const text of SYNTHETIC_MESSAGES) {
    const synthetic = message({ input_tokens: 0, output_tokens: 0 })
    synthetic.message.content = [{ type: 'text', text }]
    expect(getTokenUsage(synthetic)).toBeUndefined()
    expect(tokenCountFromLastAPIResponse([real, synthetic])).toBe(120)
  }
})

test('zero usage remains a valid response and optional cache counters default to zero', () => {
  expect(getTokenUsage(message({ input_tokens: 0, output_tokens: 0 }))).toMatchObject({ input_tokens: 0, output_tokens: 0 })
  expect(tokenCountFromLastAPIResponse([message({ input_tokens: 100, output_tokens: 20 }), message({ input_tokens: 0, output_tokens: 0 })])).toBe(0)
  expect(getTokenUsage(message({ input_tokens: 100, output_tokens: 20, cache_creation_input_tokens: null, cache_read_input_tokens: null }))).toMatchObject({ input_tokens: 100, output_tokens: 20 })
})

test('usage parsing tolerates incomplete transcript envelopes', () => {
  for (const payload of [undefined, null, 'unfinished']) {
    expect(getTokenUsage({ ...message(), message: payload } as unknown as AssistantMessage)).toBeUndefined()
  }
  const response = message({ input_tokens: 10, output_tokens: 2 })
  for (const content of [undefined, null]) {
    expect(getTokenUsage({ ...response, message: { ...response.message, content } } as unknown as AssistantMessage))
      .toMatchObject({ input_tokens: 10, output_tokens: 2 })
  }
})
