import { expect, test } from "bun:test"
import { libraryInlineMenuPosition, libraryInlineMenuStyle } from "./library-inline-menu"

const page = { left: 200, right: 600, top: -120, bottom: 920 }
const viewport = { left: 200, right: 600, top: 120, bottom: 560 }
const menu = { width: 350, height: 386 }

test("caps the popup below a caret near the toolbar and keeps it clear of the scrollbar", () => {
  const position = libraryInlineMenuPosition({ left: 585, right: 585, top: 180, bottom: 202 }, page, viewport, menu)
  expect(position).toEqual({ above: false, left: 44, inset: 328, width: 350, maxHeight: 346 })
  expect(libraryInlineMenuStyle(position)).toEqual({ left: "44px", top: "328px", width: "350px", "max-height": "346px" })
})

test("opens above a caret near the bottom using the bottom inset in the scrolled document", () => {
  const position = libraryInlineMenuPosition({ left: 265, right: 265, top: 490, bottom: 512 }, page, viewport, menu)
  expect(position).toEqual({ above: true, left: 44, inset: 436, width: 350, maxHeight: 358 })
  expect(libraryInlineMenuStyle(position)).toEqual({ left: "44px", bottom: "436px", width: "350px", "max-height": "358px" })
})

test("hides an inline menu for a scrolled-away caret and bounds a picker opened from the toolbar", () => {
  const caret = { left: 585, right: 585, top: 30, bottom: 52 }
  expect(libraryInlineMenuPosition(caret, page, viewport, menu)).toBeUndefined()
  expect(libraryInlineMenuPosition(caret, page, { ...viewport, right: 470 }, menu, true))
    .toEqual({ above: false, left: 6, inset: 246, width: 258, maxHeight: 386 })
})
