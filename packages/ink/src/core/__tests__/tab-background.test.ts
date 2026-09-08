import { expect, test } from "bun:test"
import Output from "../output.js"
import { cellAt, CharPool, createScreen, HyperlinkPool, StylePool } from "../screen.js"

test.each([0, 2])("tab padding retains the text background at offset %s across scroll frames", left => {
  const styles = new StylePool()
  const screen = createScreen(32, 2, styles, new CharPool(), new HyperlinkPool())
  const output = new Output({ width: 32, height: 2, stylePool: styles, screen })
  const text = ["folder\t21 files", "中文\t4921 files", "next\t6 files"]
    .map(line => `\u001b[48;2;68;68;68m${line}\u001b[49m`).join("\n")
  for (const top of [0, 1, 0]) {
    output.reset(32, 2, screen)
    output.clip({ x1: 0, x2: 32, y1: 0, y2: 2 })
    output.write(left, -top, text)
    const frame = output.get()
    for (const row of [0, 1]) {
      const labelWidth = top + row === 0 ? 6 : 4
      const labelStyle = cellAt(frame, left, row)!.styleId
      expect(labelStyle).not.toBe(styles.none)
      const countStart = left + labelWidth < 8 ? 8 : 16
      for (let column = left + labelWidth; column < countStart; column++) {
        expect(cellAt(frame, column, row)?.char).toBe(" ")
        expect(cellAt(frame, column, row)?.styleId).toBe(labelStyle)
      }
      expect(cellAt(frame, countStart, row)?.char).toBe(["2", "4", "6"][top + row])
    }
  }
  output.reset(32, 2, screen)
  output.write(0, 0, "plain\t21 files")
  const plain = output.get()
  expect(cellAt(plain, 6, 0)?.styleId).toBe(styles.none)
  expect(cellAt(plain, 8, 0)?.char).toBe("2")
})
