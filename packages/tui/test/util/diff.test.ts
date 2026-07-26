import { describe, expect, test } from "bun:test"
import { createTwoFilesPatch, parsePatch } from "diff"
import { DIFF_MAX_LINES, truncateDiff } from "../../src/util/diff"

function makePatch(input: { total?: number; changes: Array<[start: number, count: number]> }) {
  const total = input.total ?? 40
  const oldLines = Array.from({ length: total }, (_, i) => `line-${i}`)
  const newLines = oldLines.map((line, i) =>
    input.changes.some(([start, count]) => i >= start && i < start + count) ? `${line}-changed` : line,
  )
  return createTwoFilesPatch("a.ts", "a.ts", `${oldLines.join("\n")}\n`, `${newLines.join("\n")}\n`)
}

describe("truncateDiff", () => {
  test("短 diff 原样返回", () => {
    const patch = makePatch({ total: 6, changes: [[2, 1]] })
    const result = truncateDiff(patch)
    expect(result.hidden).toBe(0)
    expect(result.diff).toBe(patch)
  })

  test("超限 diff 截到上限并报隐藏行数", () => {
    const patch = makePatch({ changes: [[10, 6]] })
    const lines = patch.split("\n")
    expect(lines.length).toBeGreaterThan(DIFF_MAX_LINES + 2)
    const result = truncateDiff(patch)
    expect(result.diff.split("\n")).toHaveLength(DIFF_MAX_LINES)
    expect(result.hidden).toBe(lines.length - DIFF_MAX_LINES)
  })

  test("截断结果对 parsePatch 恒可解析（hunk 中间切断的回归锁）", () => {
    // 未改写 @@ 头时，这些形状全部让 parsePatch 抛「line count did not match」
    for (let changed = 1; changed <= 8; changed++) {
      const result = truncateDiff(makePatch({ changes: [[10, changed]] }))
      expect(() => parsePatch(result.diff)).not.toThrow()
    }
  })

  test("多 hunk：截在第二个 hunk 内也恒可解析", () => {
    const patch = makePatch({ total: 60, changes: [[2, 2], [40, 3]] })
    expect(parsePatch(patch).flatMap((f) => f.hunks)).toHaveLength(2)
    const result = truncateDiff(patch)
    expect(() => parsePatch(result.diff)).not.toThrow()
  })

  test("改写后的 hunk 行数与保留内容一致", () => {
    const result = truncateDiff(makePatch({ changes: [[10, 6]] }))
    const [file] = parsePatch(result.diff)
    for (const hunk of file.hunks) {
      const minus = hunk.lines.filter((l) => l.startsWith("-") || l.startsWith(" ") || l === "").length
      const plus = hunk.lines.filter((l) => l.startsWith("+") || l.startsWith(" ") || l === "").length
      expect(hunk.oldLines).toBe(minus)
      expect(hunk.newLines).toBe(plus)
    }
  })

  test("「\\ No newline」元数据行不计入行数", () => {
    const patch = createTwoFilesPatch(
      "a.ts",
      "a.ts",
      Array.from({ length: 20 }, (_, i) => `l${i}`).join("\n"),
      Array.from({ length: 20 }, (_, i) => (i === 19 ? "l19x" : `l${i}`)).join("\n"),
    )
    expect(patch).toContain("\\ No newline")
    const result = truncateDiff(patch)
    expect(() => parsePatch(result.diff)).not.toThrow()
  })
})
