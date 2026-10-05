import { expect, test } from "bun:test"
import { createRef } from "react"
import { PassThrough } from "node:stream"
import { Box, Text, renderSync } from "../src/index"
import type { DOMElement } from "../src/core/dom"
import type { Styles } from "../src/core/styles"
import { LayoutEdge } from "../src/core/layout/node"

const cases: { name: string; before: Styles; after: Styles }[] = [
  {
    name: "stretch changed to center",
    before: { width: 20, height: 20, flexDirection: "column", alignItems: "stretch" },
    after: { width: 20, height: 20, flexDirection: "column", alignItems: "center" },
  },
  {
    name: "center changed to stretch",
    before: { width: 20, height: 20, flexDirection: "row", alignItems: "center" },
    after: { width: 20, height: 20, flexDirection: "row", alignItems: "stretch" },
  },
  {
    name: "row changed to column in a square container",
    before: { width: 20, height: 20, flexDirection: "row" },
    after: { width: 20, height: 20, flexDirection: "column" },
  },
  {
    name: "column changed to row in a square container",
    before: { width: 20, height: 20, flexDirection: "column" },
    after: { width: 20, height: 20, flexDirection: "row" },
  },
  { name: "removed display:none", before: { display: "none" }, after: {} },
  { name: "removed maxWidth", before: { maxWidth: 4 }, after: {} },
  { name: "removed maxHeight", before: { maxHeight: 1 }, after: {} },
  {
    name: "removed border side override",
    before: { borderStyle: "single", borderTop: false },
    after: { borderStyle: "single" },
  },
  { name: "border side without border style", before: {}, after: { borderTop: true } },
  { name: "removed margin side override", before: { margin: 4, marginLeft: 1 }, after: { margin: 4 } },
  { name: "removed margin axis override", before: { margin: 4, marginX: 1 }, after: { margin: 4 } },
  {
    name: "changed margin shorthand with unchanged side",
    before: { margin: 4, marginLeft: 1 },
    after: { margin: 2, marginLeft: 1 },
  },
  { name: "removed padding side override", before: { padding: 4, paddingLeft: 1 }, after: { padding: 4 } },
  { name: "removed padding axis override", before: { padding: 4, paddingX: 1 }, after: { padding: 4 } },
  {
    name: "changed padding shorthand with unchanged side",
    before: { padding: 4, paddingLeft: 1 },
    after: { padding: 2, paddingLeft: 1 },
  },
  { name: "removed gap axis override", before: { gap: 4, columnGap: 1 }, after: { gap: 4 } },
  {
    name: "changed gap shorthand with unchanged axis",
    before: { gap: 4, columnGap: 1 },
    after: { gap: 2, columnGap: 1 },
  },
  {
    name: "removed overflow axis override",
    before: { overflow: "scroll", overflowY: "hidden" },
    after: { overflow: "scroll" },
  },
]

function harness(initial: Styles) {
  const stdout = Object.assign(new PassThrough(), { columns: 80, rows: 30, isTTY: true })
  const stdin = Object.assign(new PassThrough(), { isTTY: false })
  const box = createRef<DOMElement>()
  const first = createRef<DOMElement>()
  const second = createRef<DOMElement>()
  const view = (style: Styles) => (
    <Box width={60}>
      <Box ref={box} {...style}>
        <Box ref={first}>
          <Text>{"some content\nsecond line"}</Text>
        </Box>
        <Box ref={second}>
          <Text>right</Text>
        </Box>
      </Box>
    </Box>
  )
  const instance = renderSync(view(initial), {
    stdout: stdout as unknown as NodeJS.WriteStream,
    stdin: stdin as unknown as NodeJS.ReadStream,
    patchConsole: false,
  })
  return {
    async update(style: Styles) {
      instance.rerender(view(style))
      await Bun.sleep(30)
    },
    snapshot() {
      return [box, first, second].map((ref) => {
        const layout = ref.current!.yogaNode!
        return {
          width: layout.getComputedWidth(),
          height: layout.getComputedHeight(),
          left: layout.getComputedLeft(),
          top: layout.getComputedTop(),
          display: layout.getDisplay(),
          border: [LayoutEdge.Top, LayoutEdge.Left, LayoutEdge.Right, LayoutEdge.Bottom].map((edge) =>
            layout.getComputedBorder(edge),
          ),
          padding: [LayoutEdge.Top, LayoutEdge.Left, LayoutEdge.Right, LayoutEdge.Bottom].map((edge) =>
            layout.getComputedPadding(edge),
          ),
        }
      })
    },
    close() {
      instance.unmount()
      instance.cleanup()
    },
  }
}

test("explicit margin sides override shorthands on the initial render", () => {
  const view = harness({ margin: 4, marginX: 3, marginLeft: 1 })
  try {
    expect(view.snapshot()[0]!.left).toBe(1)
  } finally {
    view.close()
  }
})

test("a border side flag alone does not reserve invisible border space", () => {
  const view = harness({ borderTop: true })
  try {
    expect(view.snapshot()[0]!.border).toEqual([0, 0, 0, 0])
  } finally {
    view.close()
  }
})

test("fractional percentage width retains its fraction until cell rounding", () => {
  const view = harness({ width: "37.5%" })
  try {
    expect(view.snapshot()[0]!.width).toBe(23)
  } finally {
    view.close()
  }
})

for (const item of cases) {
  test(`updated layout matches a fresh render: ${item.name}`, async () => {
    const updated = harness(item.before)
    const fresh = harness(item.after)
    try {
      await updated.update(item.after)
      expect(updated.snapshot()).toEqual(fresh.snapshot())
    } finally {
      updated.close()
      fresh.close()
    }
  })
}
