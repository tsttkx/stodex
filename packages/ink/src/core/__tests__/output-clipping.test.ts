import { expect, test } from "bun:test"
import Output from "../output.js"
import { cellAt, CharPool, createScreen, HyperlinkPool, StylePool } from "../screen.js"

test.each([
  { column: 0, text: "Q", background: "中" },
  { column: 1, text: "Q", background: "中" },
  { column: 0, text: "文", background: "x中" },
])("cached $text at $column clears an overwritten $background", ({ column, text, background }) => {
  const styles = new StylePool()
  const chars = new CharPool()
  const links = new HyperlinkPool()
  const output = () =>
    new Output({ width: 4, height: 1, stylePool: styles, screen: createScreen(4, 1, styles, chars, links) })
  const original = output()
  original.write(column, 0, text)
  const source = original.get()
  const fresh = output()
  const cached = output()
  fresh.write(0, 0, background)
  cached.write(0, 0, background)
  fresh.write(column, 0, text)
  cached.blit(source, column, 0, 1, 1)
  const expected = fresh.get()
  const actual = cached.get()
  expect(Array.from({ length: 4 }, (_, x) => cellAt(actual, x, 0))).toEqual(
    Array.from({ length: 4 }, (_, x) => cellAt(expected, x, 0)),
  )
})

test("cached wide glyphs obey the same right clip as freshly painted glyphs", () => {
  const styles = new StylePool()
  const chars = new CharPool()
  const links = new HyperlinkPool()
  const output = () =>
    new Output({ width: 12, height: 1, stylePool: styles, screen: createScreen(12, 1, styles, chars, links) })
  const original = output()
  original.write(0, 0, "abc中文")
  const source = original.get()
  for (const right of [4, 5, 6, 7]) {
    const fresh = output()
    const cached = output()
    for (const target of [fresh, cached]) {
      target.write(right, 0, "SIDE")
      target.clip({ x1: 0, x2: right, y1: 0, y2: 1 })
    }
    fresh.write(0, 0, "abc中文")
    cached.blit(source, 0, 0, 7, 1)
    const expected = fresh.get()
    const actual = cached.get()
    expect(Array.from({ length: 12 }, (_, x) => cellAt(actual, x, 0))).toEqual(
      Array.from({ length: 12 }, (_, x) => cellAt(expected, x, 0)),
    )
  }
})

test("cached wide glyphs obey the same left clip as freshly painted glyphs", () => {
  const styles = new StylePool()
  const chars = new CharPool()
  const links = new HyperlinkPool()
  const output = () => new Output({ width: 12, height: 1, stylePool: styles, screen: createScreen(12, 1, styles, chars, links) })
  const original = output()
  original.write(0, 0, "abc中文")
  const source = original.get()
  for (const left of [3, 4, 5, 6]) {
    const fresh = output()
    const cached = output()
    for (const target of [fresh, cached]) {
      target.write(0, 0, "SIDE")
      target.clip({ x1: left, x2: 12, y1: 0, y2: 1 })
    }
    fresh.write(0, 0, "abc中文")
    cached.blit(source, 0, 0, 7, 1)
    const expected = fresh.get()
    const actual = cached.get()
    expect(Array.from({ length: 12 }, (_, x) => cellAt(actual, x, 0))).toEqual(
      Array.from({ length: 12 }, (_, x) => cellAt(expected, x, 0)),
    )
    if (left === 4) {
      expect(cellAt(actual, 3, 0)?.char).toBe("E")
      expect(cellAt(actual, 4, 0)?.char).toBe(" ")
      expect(cellAt(actual, 5, 0)?.char).toBe("文")
    }
  }
})

test("vertical clipping preserves horizontal ANSI, wide glyphs, links and soft-wrap join points", () => {
  const styles = new StylePool()
  const chars = new CharPool()
  const links = new HyperlinkPool()
  const lines = Array.from(
    { length: 24 },
    (_, index) =>
      `\u001b[32m${index} 中文👩‍💻\u001b[39m \u001b]8;;https://example.com/${index}\u0007link\u001b]8;;\u0007 tail`,
  )
  const softWrap = lines.map((_, index) => index % 3 !== 0)
  for (const left of [0, 1, 2, 5]) {
    const full = new Output({
      width: 20,
      height: 24,
      stylePool: styles,
      screen: createScreen(20, 24, styles, chars, links),
    })
    full.clip({ x1: left, x2: 12, y1: undefined, y2: undefined })
    full.write(0, 0, lines.join("\n"), softWrap)
    const reference = full.get()
    for (const top of [0, 1, 4, 17]) {
      const clipped = new Output({
        width: 20,
        height: 3,
        stylePool: styles,
        screen: createScreen(20, 3, styles, chars, links),
      })
      clipped.clip({ x1: 0, x2: 18, y1: 0, y2: 3 })
      clipped.clip({ x1: left, x2: 12, y1: -1, y2: 4 })
      clipped.write(0, -top, lines.join("\n"), softWrap)
      const actual = clipped.get()
      for (let row = 0; row < 3; row++) {
        expect(Array.from({ length: 20 }, (_, column) => cellAt(actual, column, row))).toEqual(
          Array.from({ length: 20 }, (_, column) => cellAt(reference, column, top + row)),
        )
        expect(actual.softWrap[row]).toBe(reference.softWrap[top + row])
      }
    }
  }
})

test("cached clipping preserves styled wide glyphs and links between both boundaries", () => {
  const styles = new StylePool()
  const chars = new CharPool()
  const links = new HyperlinkPool()
  const output = () => new Output({ width: 16, height: 1, stylePool: styles, screen: createScreen(16, 1, styles, chars, links) })
  for (const text of ["abc中文XYZ", "\u001b[31mabc中文\u001b[39mXYZ", "abc\u001b]8;;https://example.com\u0007中文\u001b]8;;\u0007XYZ"]) {
    const original = output()
    original.write(0, 0, text)
    const source = original.get()
    for (const left of [0, 3, 4, 5, 6]) {
      for (const right of [7, 8, 9, 10]) {
        const fresh = output()
        const cached = output()
        for (const target of [fresh, cached]) target.clip({ x1: left, x2: right, y1: 0, y2: 1 })
        fresh.write(0, 0, text)
        cached.blit(source, 0, 0, 10, 1)
        const expected = fresh.get()
        const actual = cached.get()
        expect(Array.from({ length: 16 }, (_, x) => cellAt(actual, x, 0))).toEqual(
          Array.from({ length: 16 }, (_, x) => cellAt(expected, x, 0)),
        )
      }
    }
  }
})

test("lines fitting the viewport preserve the unclipped screen including ANSI and controls", () => {
  const styles = new StylePool()
  const chars = new CharPool()
  const links = new HyperlinkPool()
  const text = [
    "\u001b[2mplain \u001b[1mbold 中文👩‍💻\u001b[22m end",
    "\u001b]8;;https://example.com\u0007link 中文\u001b]8;;\u0007",
    "tabs\there\r\u001b[2Ktail",
    "combining e\u0301 भा",
  ].join("\n")
  const full = new Output({
    width: 40,
    height: 4,
    stylePool: styles,
    screen: createScreen(40, 4, styles, chars, links),
  })
  const clipped = new Output({
    width: 40,
    height: 4,
    stylePool: styles,
    screen: createScreen(40, 4, styles, chars, links),
  })
  full.write(2, 0, text)
  clipped.clip({ x1: 0, x2: 40, y1: 0, y2: 4 })
  clipped.write(2, 0, text)
  const expected = full.get()
  const actual = clipped.get()
  expect(Array.from({ length: 160 }, (_, index) => cellAt(actual, index % 40, Math.floor(index / 40)))).toEqual(
    Array.from({ length: 160 }, (_, index) => cellAt(expected, index % 40, Math.floor(index / 40))),
  )
})
