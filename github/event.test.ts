import { expect, test } from "bun:test"
import { commentTarget } from "./event"

test.each([
  { payload: { issue: { number: 12, title: "Issue" } }, expected: { number: 12, title: "Issue", pullRequest: false } },
  { payload: { issue: { number: 24, title: "PR discussion", pull_request: {} } }, expected: { number: 24, title: "PR discussion", pullRequest: true } },
  { payload: { pull_request: { number: 36, title: "Line review" } }, expected: { number: 36, title: "Line review", pullRequest: true } },
])("routes comment target $expected.title", ({ payload, expected }) => {
  expect(commentTarget(payload)).toEqual(expected)
})

test("rejects an event with no comment target", () => {
  expect(() => commentTarget({})).toThrow("Comment event has no issue or pull request")
})
