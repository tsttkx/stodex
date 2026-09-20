import { expect, test } from "bun:test"
import { isMissingUniqueUsersColumn } from "./stat"

test("missing-column detection handles cyclic error causes", () => {
  const cause = new Error("connection failed")
  cause.cause = cause
  expect(isMissingUniqueUsersColumn(cause)).toBe(false)
})

test("missing-column detection finds a database error beside circular metadata", () => {
  const cause: { self?: unknown; error: Error } = { error: new Error("Unknown column 'unique_users'") }
  cause.self = cause
  expect(isMissingUniqueUsersColumn({ metadata: cause, cause })).toBe(true)
})

test("missing-column detection handles deep wrappers and ordinary failures", () => {
  const cause = Array.from({ length: 10_000 }).reduce<unknown>(
    (cause) => ({ cause }),
    new Error("Unknown column 'unique_users'"),
  )
  expect(isMissingUniqueUsersColumn(cause)).toBe(true)
  expect(isMissingUniqueUsersColumn(undefined)).toBe(false)
  expect(isMissingUniqueUsersColumn({ message: "Unknown column 'sessions'" })).toBe(false)
})
