import { expect, test } from "bun:test"
import { createRoot } from "solid-js"
import { scrollKeyOwner, scrollWheelOwner } from "@stodex-ai/ui/scroll-view"
import { createAutoScroll } from "@stodex-ai/ui/hooks"

function region(parent?: HTMLElement, height = 100, content = 500) {
  const element = document.createElement("div")
  element.dataset.scrollable = ""
  Object.defineProperties(element, { clientHeight: { value: height }, scrollHeight: { value: content } })
  parent?.append(element)
  return element
}

test("scroll ownership crosses empty boundaries and keeps the nearest ancestor with room", () => {
  const root = region()
  const process = region(root)
  const output = region(process)
  const text = document.createElement("span")
  output.append(text)
  process.scrollTop = 100
  expect(scrollWheelOwner(root, text, -80)).toBe(process)
  expect(scrollWheelOwner(root, text, 80)).toBe(output)
  expect(scrollKeyOwner(root, text, "page-up")).toBe(process)
  process.scrollTop = 0
  expect(scrollWheelOwner(root, text, -80)).toBe(root)
  output.scrollTop = 400
  expect(scrollWheelOwner(root, text, 80)).toBe(process)
  process.scrollTop = 400
  expect(scrollWheelOwner(root, text, 80)).toBe(root)
  const empty = region(root, 100, 100)
  expect(scrollWheelOwner(root, empty, -80)).toBe(root)
  expect(scrollWheelOwner(root, empty, 80)).toBe(root)
  const other = region()
  expect(scrollWheelOwner(root, other, -80)).toBe(other)
  const unmarked = document.createElement("div")
  other.append(unmarked)
  const inner = region(unmarked, 100, 100)
  expect(scrollWheelOwner(unmarked, inner, -80)).toBe(unmarked)
})

test("a boundary wheel pauses following while an internal wheel and browser zoom do not", async () => {
  const root = region(undefined, 100, 1000)
  const process = region(root)
  const output = region(process)
  document.body.append(root)
  const scope = createRoot((dispose) => {
    const scroll = createAutoScroll({ working: () => true })
    scroll.scrollRef(root)
    return { dispose, scroll }
  })
  try {
    await Promise.resolve()
    root.scrollTop = 900
    process.scrollTop = 100
    output.dispatchEvent(new WheelEvent("wheel", { deltaY: -80, bubbles: true }))
    expect(scope.scroll.userScrolled()).toBe(false)
    process.scrollTop = 0
    const zoom = new WheelEvent("wheel", { deltaY: -80, bubbles: true })
    // Happy DOM does not initialize WheelEvent's modifier keys.
    Object.defineProperty(zoom, "ctrlKey", { value: true })
    output.dispatchEvent(zoom)
    expect(scope.scroll.userScrolled()).toBe(false)
    output.dispatchEvent(new WheelEvent("wheel", { deltaY: -80, bubbles: true }))
    expect(scope.scroll.userScrolled()).toBe(true)
  } finally {
    scope.dispose()
    root.remove()
  }
})
