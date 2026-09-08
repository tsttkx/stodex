import { describe, expect, test } from "bun:test"
import { TaskOutput } from "@opencode-ai/core/hook"
import path from "node:path"
import { tmpdir } from "./fixture/tmpdir"

describe("Claude hook TaskOutput", () => {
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
      `one\ntwo\nOutput truncated (0KB total). Full output saved to: ${output.outputPath}`,
    )
    expect(await Bun.file(output.outputPath).text()).toBe("zero\none\n[stderr] zero\ntwo\n")
  })
})
