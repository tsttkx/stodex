import { expect, test } from "bun:test"
import type { ToolPart } from "@stodex-ai/sdk/v2"
import { webSearchResults } from "./web-search-results"

const part: ToolPart = {
  id: "p",
  sessionID: "s",
  messageID: "m",
  callID: "c",
  type: "tool",
  tool: "websearch",
  state: {
    status: "completed",
    input: { query: "Bun" },
    metadata: {},
    output: "",
    title: "websearch",
    time: { start: 1, end: 2 },
  },
}

test("native hits preserve exact URLs and titles without model-facing JSON punctuation", () => {
  if (part.state.status !== "completed") throw new Error("fixture")
  const hit = { title: 'Bun docs "中文"', url: "https://bun.com/docs?q=a&b=c" }
  expect(webSearchResults({ ...part, state: { ...part.state, metadata: { results: [{ content: [hit] }] } } })).toEqual([
    hit,
  ])
  expect(
    webSearchResults({
      ...part,
      state: { ...part.state, output: `Web search results\n\nLinks: ${JSON.stringify([hit])}\n\nREMINDER: test` },
    }),
  ).toEqual([hit])
})

test("invalid URLs are not clickable and unknown legacy text retains its fallback", () => {
  if (part.state.status !== "completed") throw new Error("fixture")
  expect(
    webSearchResults({
      ...part,
      state: {
        ...part.state,
        metadata: { results: [{ content: [{ url: "javascript:alert(1)" }, { url: "https://" }, null] }] },
      },
    }),
  ).toEqual([])
  expect(webSearchResults({ ...part, state: { ...part.state, output: "Links: [broken]\n" } })).toBeUndefined()
  expect(webSearchResults({ ...part, state: { ...part.state, output: "[Bun](https://bun.com)" } })).toBeUndefined()
  expect(webSearchResults({ ...part, state: { ...part.state, metadata: { results: [] } } })).toEqual([])
})
