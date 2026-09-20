import { describe, expect, test } from "bun:test"
import { handleDocumentSearchKeydown } from "./search-keydown"

function press(value: string, start: number, end: number, key: string, options: KeyboardEventInit = {}, direction: "forward" | "backward" = "forward") {
  const input = document.createElement("input")
  input.value = value
  input.setSelectionRange(start, end, direction)
  const result = { value, handled: false }
  result.handled = handleDocumentSearchKeydown(input, new KeyboardEvent("keydown", { key, cancelable: true, ...options }), value, (value) => { result.value = value })
  return { ...result, start: input.selectionStart, end: input.selectionEnd, direction: input.selectionDirection }
}

describe("document search editing", () => {
  for (const grapheme of ["😀", "e\u0301", "👩‍💻", "🇨🇳"]) {
    test(`moves and deletes complete graphemes: ${grapheme}`, () => {
      const text = `a${grapheme}b`
      expect(press(text, 1, 1, "ArrowRight").start).toBe(1 + grapheme.length)
      expect(press(text, 1 + grapheme.length, 1 + grapheme.length, "ArrowLeft").start).toBe(1)
      expect(press(text, 1, 1, "Delete").value).toBe("ab")
      expect(press(text, 1 + grapheme.length, 1 + grapheme.length, "Backspace").value).toBe("ab")
      expect(press("ab", 1, 1, grapheme)).toMatchObject({ handled: true, value: text, start: 1 + grapheme.length })
    })
  }

  test("Shift+Home and Shift+End retain the anchor of a backward selection", () => {
    expect(press("abcdef", 2, 4, "Home", { shiftKey: true }, "backward")).toMatchObject({ start: 0, end: 4, direction: "backward" })
    expect(press("abcdef", 2, 4, "End", { shiftKey: true }, "backward")).toMatchObject({ start: 4, end: 6, direction: "forward" })
  })

  test("shift arrows cross the anchor without splitting graphemes", () => {
    expect(press("a😀b", 1, 3, "ArrowRight", { shiftKey: true }, "backward")).toMatchObject({ start: 3, end: 3 })
    expect(press("a😀b", 1, 3, "ArrowLeft", { shiftKey: true })).toMatchObject({ start: 1, end: 1 })
  })

  test("preserves ASCII selection, boundaries and shortcut handling", () => {
    expect(press("abcd", 1, 3, "x")).toMatchObject({ value: "axd", start: 2 })
    expect(press("abcd", 1, 3, "ArrowLeft")).toMatchObject({ start: 1, end: 1 })
    expect(press("abcd", 1, 3, "ArrowRight")).toMatchObject({ start: 3, end: 3 })
    expect(press("abcd", 0, 0, "Backspace").value).toBe("abcd")
    expect(press("abcd", 4, 4, "Delete").value).toBe("abcd")
    expect(press("abcd", 2, 2, "a", { ctrlKey: true })).toMatchObject({ start: 0, end: 4 })
    expect(press("abcd", 2, 2, "F1").handled).toBe(false)
    expect(press("abcd", 2, 2, "x", { isComposing: true }).handled).toBe(false)
    expect(press("abcd", 2, 2, "x", { altKey: true }).handled).toBe(false)
  })
})
