import { expect, test } from 'bun:test'
import { validateAgainstSchema } from '../engine/structuredOutput.js'

const schema = {
  type: 'object',
  required: ['name', 'count'],
  properties: {
    name: { type: 'string' },
    count: { type: 'number' },
  },
  additionalProperties: false,
}

test('valid object passes', () => {
  const { valid, errors } = validateAgainstSchema(
    { name: 'a', count: 1 },
    schema,
  )
  expect(valid).toBe(true)
  expect(errors).toEqual([])
})

test('missing field fails', () => {
  const { valid, errors } = validateAgainstSchema({ name: 'a' }, schema)
  expect(valid).toBe(false)
  expect(errors.length).toBeGreaterThan(0)
})

test('type error fails', () => {
  const { valid } = validateAgainstSchema({ name: 'a', count: 'x' }, schema)
  expect(valid).toBe(false)
})

test('same schema reuses cache', () => {
  validateAgainstSchema({ name: 'a', count: 1 }, schema)
  // second use of the same schema object should hit cache (not throwing is enough)
  expect(validateAgainstSchema({ name: 'b', count: 2 }, schema).valid).toBe(
    true,
  )
})

test('async schemas cannot pass synchronous output validation through a truthy Promise', async () => {
  const result = validateAgainstSchema({ count: 'invalid' }, {
    $async: true,
    type: 'object',
    properties: { count: { type: 'number' } },
    required: ['count'],
  })
  const value: unknown = result.valid
  // Consume the pre-fix rejection so the regression does not leak an unhandled Promise.
  if (value instanceof Promise) await value.catch(() => undefined)
  expect(result.valid).toBe(false)
  expect(result.errors).toContain('Async JSON Schemas are not supported')
})
