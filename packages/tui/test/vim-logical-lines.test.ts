import { expect, test } from "bun:test"
import { Cursor } from "../src-ink/claude/Cursor"
import {
  executeIndent,
  executeJoin,
  executeOpenLine,
  executePaste,
  type OperatorContext,
} from "../src-ink/claude/vim/operators"

const text = "abcdefghij\nnext\nlast"

test.each([5, 80])("Vim join uses the logical line at width %i", (columns) => {
  const context = operatorContext(text, columns, 6)
  executeJoin(1, context)
  expect(context.result.text).toBe("abcdefghij next\nlast")
  expect(context.result.offset).toBe(10)
})

test.each([5, 80])("Vim indent uses the logical line at width %i", (columns) => {
  const context = operatorContext(text, columns, 6)
  executeIndent(">", 2, context)
  expect(context.result.text).toBe("  abcdefghij\n  next\nlast")
  expect(context.result.offset).toBe(2)
})

test.each(["above", "below"] as const)("Vim opens a logical line %s a wrapped row", (direction) => {
  const context = operatorContext(text, 5, 6)
  executeOpenLine(direction, context)
  expect(context.result.text).toBe(direction === "above" ? `\n${text}` : "abcdefghij\n\nnext\nlast")
  expect(context.result.offset).toBe(direction === "above" ? 0 : 11)
  expect(context.result.insert).toBe(true)
})

test.each([false, true])("Vim linewise paste keeps logical line ordering (after=%s)", (after) => {
  const context = operatorContext(text, 5, 6)
  executePaste(after, 2, context)
  expect(context.result.text).toBe(after ? "abcdefghij\ninserted\ninserted\nnext\nlast" : `inserted\ninserted\n${text}`)
  expect(context.result.offset).toBe(after ? 11 : 0)
})

function operatorContext(text: string, columns: number, offset: number) {
  const result = { text, offset, insert: false }
  return {
    result,
    cursor: Cursor.fromText(text, columns, offset),
    text,
    setText: (value) => {
      result.text = value
    },
    setOffset: (value) => {
      result.offset = value
    },
    enterInsert: (value) => {
      result.offset = value
      result.insert = true
    },
    getRegister: () => "inserted\n",
    setRegister: () => {},
    getLastFind: () => null,
    setLastFind: () => {},
    recordChange: () => {},
  } satisfies OperatorContext & { result: typeof result }
}
