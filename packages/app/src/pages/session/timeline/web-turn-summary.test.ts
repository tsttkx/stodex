import { expect, test } from "bun:test"
import { TimelineRow } from "./timeline-row"
import { webTurnSummaryRows } from "./web-turn-summary"

const diff = (id: string, file: string, additions: number) => new TimelineRow.DiffSummary({
  userMessageID: id, diffs: [{ file, patch: id, additions, deletions: 1 }],
})
const footer = (id: string) => new TimelineRow.Footer({ userMessageID: id, messageID: id + "-reply", partID: "text" })
const prose = (id: string) => new TimelineRow.AssistantPart({
  userMessageID: id, previousAssistantPart: false,
  group: { type: "part", key: id, ref: { messageID: id + "-reply", partID: "text" } },
})

test("background edits share one card between the last content and its actions, scoped to the human prompt", () => {
  const turns = [
    { id: "one", notification: false, rows: [prose("one"), diff("one", "src/main.ts", 2), footer("one")] },
    { id: "receipt", notification: true, rows: [diff("receipt", "D:/Repo/SRC/main.ts", 5), diff("receipt", "data.md", 9)] },
    { id: "agent", notification: true, rows: [prose("agent"), footer("agent")] },
    { id: "two", notification: false, rows: [prose("two"), diff("two", "src/main.ts", 1), footer("two")] },
  ]
  const rows = webTurnSummaryRows(turns, undefined, "D:/Repo")
  expect(rows.map(row => row._tag)).toEqual(["AssistantPart", "AssistantPart", "DiffSummary", "Footer", "AssistantPart", "DiffSummary", "Footer"])
  const cards = rows.filter(row => row._tag === "DiffSummary")
  expect(cards.map(row => row.userMessageID)).toEqual(["one", "two"])
  expect(cards[0].diffs[0]).toMatchObject({ file: "src/main.ts", additions: 7, deletions: 2, edits: [{ patch: "one" }, { patch: "receipt" }] })
  expect(cards[0].diffs[1].file).toBe("data.md")
  expect(rows[3]).toEqual(new TimelineRow.Footer({ ...footer("agent"), afterChanges: true }))
  expect(cards[1].diffs[0].additions).toBe(1)
  expect(webTurnSummaryRows(turns, "agent", "D:/Repo").filter(row => row._tag === "DiffSummary").map(row => row.userMessageID)).toEqual(["two"])
})

test("a partial page beginning at a receipt waits for its actual owner", () => {
  const receipt = { id: "receipt", notification: true, rows: [prose("receipt"), diff("receipt", "main.ts", 5)] }
  expect(webTurnSummaryRows([receipt], undefined, ".")).toEqual([prose("receipt")])
  expect(webTurnSummaryRows([{ id: "one", notification: false, rows: [] }, receipt], undefined, ".").at(-1)).toMatchObject({ _tag: "DiffSummary", userMessageID: "one" })
})

test("a live turn reuses archived file cards and footers, including after history is prepended", () => {
  const archived = [
    { id: "previous", notification: false, rows: [diff("previous", "src/main.ts", 4)] },
    { id: "receipt", notification: true, rows: [diff("receipt", "D:/Repo/src/main.ts", 2), footer("receipt")] },
  ]
  const before = webTurnSummaryRows(archived, undefined, "D:/Repo")
  const after = webTurnSummaryRows([
    { id: "older", notification: false, rows: [prose("older")] },
    ...archived, { id: "live", notification: false, rows: [prose("live")] },
  ], "live", "D:/Repo")
  expect(after[1]).toBe(before[0])
  expect(after[2]).toBe(before[1])
  const revised = webTurnSummaryRows([
    archived[0], { ...archived[1], rows: [diff("receipt", "D:/Repo/src/main.ts", 7)] },
  ], undefined, "D:/Repo")
  expect(revised[0]).toMatchObject({ diffs: [{ additions: 11 }] })
  expect(webTurnSummaryRows(archived, undefined, "D:/Other")[0]).toMatchObject({
    diffs: [{ additions: 4 }, { additions: 2 }],
  })
})
