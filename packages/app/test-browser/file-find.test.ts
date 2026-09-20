import { expect, spyOn, test } from "bun:test"
import { createRoot } from "solid-js"
import { createFileFind } from "@opencode-ai/session-ui/pierre/file-find"

test.each([
  ["İneedle", "needle", ["needle"]],
  ["İ needle end", "needle", ["needle"]],
  ["🙂İNEEDLE", "needle", ["NEEDLE"]],
  ["İ", "i", ["İ"]],
  ["ΟΣ", "ος", ["ΟΣ"]],
  ["İİ", "İ", ["İ", "İ"]],
  ["İİ", "i", ["İ", "İ"]],
  ["needle NEEDLE", "needle", ["needle", "NEEDLE"]],
  ["🙂İneedle", "absent", []],
] as const)("file search maps case-folded offsets back to %j", (text, query, selected) => {
  const wrapper = document.createElement("div")
  const shadow = wrapper.attachShadow({ mode: "open" })
  const content = document.createElement("div")
  content.dataset.content = ""
  const line = document.createElement("div")
  line.dataset.line = ""
  Array.from(text).forEach((character) => line.appendChild(document.createTextNode(character)))
  content.appendChild(line)
  shadow.appendChild(content)
  document.body.appendChild(wrapper)
  const ranges = spyOn(document, "createRange")
  const state = createRoot((dispose) => ({
    dispose,
    find: createFileFind({ wrapper: () => wrapper, overlay: () => undefined, getRoot: () => shadow }),
  }))
  try {
    state.find.focus()
    state.find.setQuery(query)
    expect(state.find.count()).toBe(selected.length)
    expect(ranges.mock.results.map((result) => result.value.toString())).toEqual(selected)
  } finally {
    state.find.close()
    state.dispose()
    ranges.mockRestore()
    wrapper.remove()
  }
})
