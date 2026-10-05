import { expect, test } from "bun:test"
import { createMemo, createRoot } from "solid-js"
import { createCommentSessionForTest } from "@/context/comments"

test.each(["main.ts", "constructor", "__proto__", "toString"])("reactively updates comments for %s", (file) => {
  createRoot((dispose) => {
    const comments = createCommentSessionForTest()
    const list = createMemo(() => comments.list(file).map((item) => item.comment))
    const all = createMemo(() => comments.all().map((item) => item.comment))
    expect(list()).toEqual([])
    expect(all()).toEqual([])
    const added = comments.add({ file, comment: "first", selection: { start: 1, end: 1 } })
    expect(list()).toEqual(["first"])
    expect(all()).toEqual(["first"])
    comments.update(file, added.id, "second")
    expect(list()).toEqual(["second"])
    expect(all()).toEqual(["second"])
    comments.remove(file, added.id)
    expect(list()).toEqual([])
    expect(all()).toEqual([])
    comments.replace([{ ...added, comment: "restored" }])
    expect(list()).toEqual(["restored"])
    expect(all()).toEqual(["restored"])
    comments.clear()
    expect(list()).toEqual([])
    expect(all()).toEqual([])
    dispose()
  })
})
