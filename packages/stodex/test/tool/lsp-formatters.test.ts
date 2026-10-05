import { expect, test } from "bun:test"
import { formatGoToDefinitionResult } from "../../src/tool/lsp-formatters"

const range = { start: { line: 1, character: 2 }, end: { line: 1, character: 4 } }

test.each([null, undefined])("LSP definition output ignores empty array entries: %s", (empty) => {
  const result = [empty, { uri: "file:///project/source.ts", range }]
  expect(formatGoToDefinitionResult(result as unknown as Parameters<typeof formatGoToDefinitionResult>[0])).toContain(
    "source.ts:2:3",
  )
})

test("LSP definition output keeps location links when other entries are null", () => {
  const result = [null, { targetUri: "file:///project/linked.ts", targetRange: range, targetSelectionRange: range }]
  expect(formatGoToDefinitionResult(result as unknown as Parameters<typeof formatGoToDefinitionResult>[0])).toContain(
    "linked.ts:2:3",
  )
})

test("LSP definition output treats an array of null entries as no definitions", () => {
  expect(formatGoToDefinitionResult([null] as unknown as Parameters<typeof formatGoToDefinitionResult>[0])).toStartWith(
    "No definition found.",
  )
})
