import { expect, test } from "bun:test"
import {
  formatDocumentSymbolResult,
  formatFindReferencesResult,
  formatGoToDefinitionResult,
  formatHoverResult,
  formatIncomingCallsResult,
  formatOutgoingCallsResult,
  formatPrepareCallHierarchyResult,
  formatWorkspaceSymbolResult,
} from "../../src/tool/lsp-formatters"

const range = { start: { line: 1, character: 2 }, end: { line: 1, character: 4 } }
const symbol = { name: "retained", kind: 12, range, selectionRange: range }

for (const format of [
  formatDocumentSymbolResult,
  formatFindReferencesResult,
  formatGoToDefinitionResult,
  formatHoverResult,
  formatIncomingCallsResult,
  formatOutgoingCallsResult,
  formatPrepareCallHierarchyResult,
  formatWorkspaceSymbolResult,
]) {
  test(`${format.name} handles malformed top-level values and empty batches`, () => {
    for (const input of [undefined, null, false, 42, "broken", {}, [], [null, false, 42, "broken", {}]]) {
      expect(format(input)).toStartWith("No ")
    }
  })
}

test("definition and reference formatting exclude invalid nested positions", () => {
  const malformed = [
    null,
    {},
    { start: null, end: {} },
    { start: { line: 3, character: 0 }, end: { line: 2, character: 4 } },
    { start: { line: 1, character: 8 }, end: { line: 1, character: 4 } },
    ...[-1, 0.5, Infinity, NaN, "1"].map((line) => ({
      ...range,
      start: { line, character: 2 },
    })),
  ].map((range) => ({ uri: "file:///workspace/bad.ts", range }))
  const valid = { uri: "file:///workspace/good.ts", range }
  expect(formatGoToDefinitionResult([...malformed, valid])).toBe("Defined in /workspace/good.ts:2:3")
  expect(formatFindReferencesResult([...malformed, valid])).toBe("Found 1 reference:\n  /workspace/good.ts:2:3")
})

test("document symbols retain flat and hierarchical results from different servers", () => {
  const output = formatDocumentSymbolResult([
    null,
    { name: "bad", kind: 12, location: { uri: 42, range } },
    { ...symbol, children: [{ ...symbol, name: "child", children: [null] }] },
    { name: "flat", kind: 12, location: { uri: "file:///workspace/flat.ts", range } },
  ])
  expect(output).toContain("retained (Function) - Line 2")
  expect(output).toContain("  child (Function) - Line 2")
  expect(output).toContain("flat (Function) - Line 2")
  expect(output).not.toContain("bad")
})

test("hover formatting combines valid providers and retains MarkedString variants", () => {
  expect(
    formatHoverResult([
      null,
      { contents: [null] },
      { contents: "plain" },
      { contents: { language: "typescript", value: "number" }, range },
      { contents: ["text", { language: "typescript", value: "string" }] },
    ]),
  ).toBe("plain\n\nHover info at 2:3:\n\nnumber\n\ntext\n\nstring")
})

test("URI formatting retains encoded file names and malformed-escape fallback", () => {
  expect(formatGoToDefinitionResult({ uri: "file:///workspace/%E4%B8%AD%E6%96%87%20%2525.ts", range })).toBe(
    "Defined in /workspace/中文 %25.ts:2:3",
  )
  expect(formatGoToDefinitionResult({ uri: "file:///workspace/bad%zz.ts", range })).toBe(
    "Defined in /workspace/bad%zz.ts:2:3",
  )
})

test("call formatting retains valid callers when optional call-site ranges are malformed", () => {
  const item = { ...symbol, uri: "file:///workspace/caller.ts" }
  expect(formatIncomingCallsResult([{ from: item, fromRanges: {} }])).toContain("retained (Function) - Line 2")
  expect(formatOutgoingCallsResult([{ to: item, fromRanges: [null, {}, range] }])).toContain("[called from: 2:3]")
  expect(formatIncomingCallsResult([{ from: null }, { from: { ...item, range: null } }])).toBe(
    "No incoming calls found (nothing calls this function)",
  )
  expect(formatOutgoingCallsResult([{ to: null }, { to: { ...item, uri: 42 } }])).toBe(
    "No outgoing calls found (this function calls nothing)",
  )
})
