import { describe, expect, test } from "bun:test"
import { TaskOutput } from "@opencode-ai/core/hook"
import path from "node:path"
import { tmpdir } from "./fixture/tmpdir"

describe("Claude hook TaskOutput", () => {
  test("counts UTF-8 bytes across both output streams before spilling", async () => {
    await using tmp = await tmpdir()
    const output = new TaskOutput(path.join(tmp.path, "unicode.output"), undefined, 5)
    output.writeStdout("中")
    expect(output.totalBytes).toBe(3)
    expect(output.isOverflowed).toBeFalse()
    output.writeStderr("文")
    expect(output.totalBytes).toBe(6)
    expect(output.isOverflowed).toBeTrue()
    await output.flush()
    expect(await Bun.file(output.outputPath).text()).toBe("中[stderr] 文")
  })

  test("reports actual UTF-8 progress bytes for non-ASCII output", async () => {
    await using tmp = await tmpdir()
    const progress: number[] = []
    const output = new TaskOutput(path.join(tmp.path, "unicode-progress.output"), (event) =>
      progress.push(event.totalBytes),
    )
    output.writeStdout("first\n中文\n")
    expect(progress).toEqual([13])
    expect(output.totalBytes).toBe(13)
  })

  test("keeps complete first lines and split lines separate across stdout and stderr", async () => {
    await using tmp = await tmpdir()
    const progress: Array<{ lastLines: string; isIncomplete: boolean }> = []
    const output = new TaskOutput(path.join(tmp.path, "chunks.output"), (event) => progress.push(event), 0)
    output.writeStdout("first\nsec")
    output.writeStderr("failure\n")
    output.writeStdout("ond\n")
    await output.flush()
    expect(progress.map((event) => event.lastLines)).toEqual(["first", "first\nfailure", "first\nfailure\nsecond"])
    expect(progress.every((event) => event.isIncomplete)).toBeTrue()
    expect(await output.getStdout()).toStartWith("first\nfailure\nsecond\nOutput truncated")
    expect(await Bun.file(output.outputPath).text()).toBe("first\nsec[stderr] failure\nond\n")
  })

  test("bounds unfinished Unicode lines and keeps the recent tail after many lines", async () => {
    await using tmp = await tmpdir()
    const progress: Array<{ lastLines: string; totalLines: number }> = []
    const output = new TaskOutput(path.join(tmp.path, "bounded.output"), (event) => progress.push(event), 0)
    output.writeStdout("😀".repeat(5_000) + "z")
    output.writeStdout("\n")
    expect(Buffer.byteLength(progress[0]!.lastLines, "utf8")).toBeLessThanOrEqual(4_096)
    expect(progress[0]!.lastLines).not.toContain("\uFFFD")
    output.writeStdout(Array.from({ length: 10_000 }, (_, index) => `row ${index}\n`).join(""))
    await output.flush()
    expect(progress.at(-1)).toMatchObject({
      totalLines: 10_001,
      lastLines: "row 9995\nrow 9996\nrow 9997\nrow 9998\nrow 9999",
    })
    expect((await Bun.file(output.outputPath).text()).startsWith("😀".repeat(5_000) + "z\n")).toBeTrue()
  })

  test("shares one memory budget between stdout and stderr", async () => {
    await using tmp = await tmpdir()
    const output = new TaskOutput(path.join(tmp.path, "combined.output"), undefined, 5)
    output.writeStdout("1234")
    output.writeStderr("5")
    expect(output.isOverflowed).toBeFalse()
    expect(await output.getStdout()).toBe("1234")
    expect(output.getStderr()).toBe("5")

    output.writeStdout("6\n")
    expect(output.isOverflowed).toBeTrue()
    await output.flush()
    expect(await Bun.file(output.outputPath).text()).toBe("1234[stderr] 56\n")
  })

  test("spills combined output and returns Claude's recent-line tail", async () => {
    await using tmp = await tmpdir()
    const output = new TaskOutput(path.join(tmp.path, "tail.output"), undefined, 5)
    output.writeStdout("zero\none\n")
    output.writeStderr("zero\ntwo\n")
    await output.flush()

    expect(output.getStderr()).toBe("")
    expect(await output.getStdout()).toBe(
      `zero\none\nzero\ntwo\nOutput truncated (0KB total). Full output saved to: ${output.outputPath}`,
    )
    expect(await Bun.file(output.outputPath).text()).toBe("zero\none\n[stderr] zero\ntwo\n")
  })
})
