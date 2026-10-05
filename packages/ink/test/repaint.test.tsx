import { expect, test } from "bun:test"
import { PassThrough } from "node:stream"
import { Box, Text, instances, renderSync } from "../src/index"

for (const method of ["repaint", "resetLineCount", "exitAlternateScreen"] as const) {
  test(`${method} restores unchanged text after invalidating the frame`, () => {
    const stdout = Object.assign(new PassThrough(), { columns: 80, rows: 24, isTTY: true })
    const stdin = Object.assign(new PassThrough(), { isTTY: false })
    const writes: string[] = []
    stdout.on("data", (chunk) => writes.push(chunk.toString()))
    const instance = renderSync(
      <Box>
        <Text>RestoredContent</Text>
      </Box>,
      {
        stdout: stdout as unknown as NodeJS.WriteStream,
        stdin: stdin as unknown as NodeJS.ReadStream,
        patchConsole: false,
        exitOnCtrlC: false,
      },
    )
    const ink = instances.get(stdout as unknown as NodeJS.WriteStream)!
    try {
      ink.onRender()
      writes.length = 0
      ink[method]()
      ink.onRender()
      expect(writes.join("")).toContain("RestoredContent")
    } finally {
      instance.unmount()
      instance.cleanup()
      stdout.destroy()
      stdin.destroy()
    }
  })
}
