import { expect, spyOn, test } from "bun:test"
import { markCommentedFileLines } from "@opencode-ai/session-ui/pierre/commented-lines"

function fixture() {
  const root = document.createElement("div").attachShadow({ mode: "open" })
  root.innerHTML = `
    <span data-line="49"></span>
    <span data-line="50"></span><span data-column-number="50"></span>
    <span data-line="51"></span><span data-column-number="51"></span>
    <span data-line-annotation="annotation,51"></span>
    <span data-line="52"></span>
    <span data-line-annotation="annotation,52"></span>
    <span data-line="25000"></span>
    <span data-line="invalid"></span>
  `
  return root
}

test("file comments mark reversed ranges, gutters and annotations and clear stale marks", () => {
  const root = fixture()
  markCommentedFileLines(root, [{ start: 51, end: 50 }])
  expect(root.querySelectorAll("[data-comment-selected]").length).toBe(5)
  expect(root.querySelector('[data-line="49"]')?.hasAttribute("data-comment-selected")).toBe(false)
  expect(root.querySelector('[data-line="52"]')?.hasAttribute("data-comment-selected")).toBe(false)
  markCommentedFileLines(root, [
    { start: 49, end: 49 },
    { start: 52, end: 52 },
  ])
  expect(root.querySelectorAll("[data-comment-selected]").length).toBe(3)
  expect(root.querySelector('[data-line="50"]')?.hasAttribute("data-comment-selected")).toBe(false)
  markCommentedFileLines(root, [])
  expect(root.querySelectorAll("[data-comment-selected]").length).toBe(0)
})

test("virtualized file comments do not query the DOM once per offscreen line", () => {
  const root = fixture()
  const query = spyOn(root, "querySelectorAll")
  const started = performance.now()
  try {
    markCommentedFileLines(root, [{ start: 1, end: 20000 }])
    const count = query.mock.calls.length
    console.info(`comment range 20000: ${count} DOM queries, ${(performance.now() - started).toFixed(2)}ms`)
    expect(root.querySelectorAll("[data-comment-selected]").length).toBe(8)
    expect(root.querySelector('[data-line="25000"]')?.hasAttribute("data-comment-selected")).toBe(false)
    expect(count).toBeLessThanOrEqual(5)
  } finally {
    query.mockRestore()
  }
})
