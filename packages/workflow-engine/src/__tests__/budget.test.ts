import { expect, test } from 'bun:test'
import { Budget, BudgetExhaustedError } from '../engine/budget.js'

test('total=null means unlimited', () => {
  const b = new Budget(null)
  expect(b.total).toBeNull()
  expect(b.remaining()).toBe(Infinity)
  b.addOutputTokens(999999)
  expect(b.spent()).toBe(999999)
  expect(() => b.assertCanSpend()).not.toThrow()
})

test('accumulates and throws when cap exceeded', () => {
  const b = new Budget(100)
  expect(b.remaining()).toBe(100)
  b.addOutputTokens(40)
  expect(b.spent()).toBe(40)
  expect(b.remaining()).toBe(60)
  expect(() => b.assertCanSpend()).not.toThrow()
  b.addOutputTokens(60)
  expect(b.spent()).toBe(100)
  expect(() => b.assertCanSpend()).toThrow(BudgetExhaustedError)
})

test('addOutputTokens ignores negative values', () => {
  const b = new Budget(100)
  b.addOutputTokens(-50)
  expect(b.spent()).toBe(0)
})

test('concurrent reservations cannot exceed the shared cap', () => {
  const b = new Budget(10, 2)
  const first = b.reserve()
  const second = b.reserve()
  expect(first.maxTokens).toBe(5)
  expect(second.maxTokens).toBe(5)
  expect(b.remaining()).toBe(0)
  expect(() => b.reserve()).toThrow(BudgetExhaustedError)

  first.settle(3)
  expect(b.spent()).toBe(3)
  expect(b.remaining()).toBe(2)
  second.release()
  expect(b.remaining()).toBe(7)
})

test('failed reservations release their full allowance', () => {
  const b = new Budget(10, 1)
  const reservation = b.reserve(7)
  expect(b.remaining()).toBe(3)
  reservation.release()
  expect(b.spent()).toBe(0)
  expect(b.remaining()).toBe(10)
})

test('settlement fails closed when an adapter exceeds its reservation', () => {
  const b = new Budget(10, 2)
  const reservation = b.reserve()
  expect(() => reservation.settle(6)).toThrow(BudgetExhaustedError)
  expect(b.spent()).toBe(6)
  expect(b.remaining()).toBe(4)
  reservation.release()
  reservation.settle(6)
  expect(b.spent()).toBe(6)
})
