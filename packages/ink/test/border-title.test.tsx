import { expect, test } from "bun:test"
import { Box } from "../src/index"
import { renderToScreen } from "../src/core/render-to-screen"
import { cellAt } from "../src/core/screen"

for (const item of [
  { name: "colored ASCII", content: "\x1b[31mABCDEFGHIJKLMN\x1b[39m", expected: "ABCDEFGH", width: 8 },
  { name: "Chinese", content: "中文标题内容很长", expected: "中文标题", width: 8 },
  { name: "wide boundary", content: "中文标题内容很长", expected: "中文标", width: 7 },
  { name: "emoji", content: "😀😀😀😀😀😀", expected: "😀😀😀😀", width: 8 },
]) {
  for (const position of ["top", "bottom"] as const) {
    test(`${position} border clips ${item.name} titles by terminal cells`, () => {
      const { screen } = renderToScreen(
        <Box width={30}>
          <Box
            width={item.width}
            height={3}
            borderStyle="single"
            borderText={{ content: item.content, position, align: "start" }}
          />
        </Box>,
        30,
      )
      const cells = Array.from(
        { length: screen.width },
        (_, x) => cellAt(screen, x, position === "top" ? 0 : 2)?.char ?? "",
      )
      expect(cells.slice(0, item.width).join("").trim()).toBe(item.expected)
      expect(cells.slice(item.width).join("").trim()).toBe("")
    })
  }
}
