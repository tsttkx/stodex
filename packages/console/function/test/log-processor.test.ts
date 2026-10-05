/// <reference types="bun" />
import { expect, mock, test } from "bun:test"

mock.module("@opencode-ai/console-resource", () => ({ Resource: {} }))
const { parseMetric } = await import("../src/log-processor")

test.each(
  [
    undefined,
    null,
    42,
    {},
    [],
    "ordinary log",
    "_metric:",
    "_metric:{",
    "_metric:null",
    "_metric:[]",
    "_metric:42",
    '_metric:"text"',
  ].map((value) => ({ value })),
)("ignores malformed or unrelated metric logs: $value", ({ value }) => {
  expect(parseMetric(value)).toBeUndefined()
})

test("preserves structured provider metrics including false and zero", () => {
  expect(parseMetric('_metric:{"is_stream":false,"tokens.input":0,"llm.error.code":429}')).toEqual({
    is_stream: false,
    "tokens.input": 0,
    "llm.error.code": 429,
  })
})
