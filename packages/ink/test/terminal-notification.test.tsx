import { expect, test } from "bun:test"
import { PassThrough } from "node:stream"
import { renderSync, Text } from "../src/index"
import {
  TerminalWriteProvider,
  useTerminalNotification,
  type TerminalNotification,
} from "../src/hooks/useTerminalNotification"

test("Kitty notification title and body round-trip multiline Unicode without raw controls", () => {
  const writes: string[] = []
  let notification: TerminalNotification | undefined
  function Probe() {
    notification = useTerminalNotification()
    return <Text>ready</Text>
  }
  const stdout = Object.assign(new PassThrough(), { columns: 80, rows: 24, isTTY: true })
  const stdin = Object.assign(new PassThrough(), {
    isTTY: true,
    setRawMode: () => stdin,
    ref: () => stdin,
    unref: () => stdin,
  })
  const instance = renderSync(
    <TerminalWriteProvider value={(data) => writes.push(data)}>
      <Probe />
    </TerminalWriteProvider>,
    {
      stdout: stdout as unknown as NodeJS.WriteStream,
      stdin: stdin as unknown as NodeJS.ReadStream,
      patchConsole: false,
    },
  )
  try {
    const title = "任务\n已完成"
    const message = "第一行\t第二列\n😀"
    notification!.notifyKitty({ title, message, id: 42 })
    expect(writes).toHaveLength(3)
    for (const [index, expected] of [title, message].entries()) {
      const sequence = writes[index]
      const match = sequence.match(/^\x1b\]99;([^;]+);(.*?)(?:\x07|\x1b\\)$/s)
      expect(match).not.toBeNull()
      expect(match![2]).not.toMatch(/[\x00-\x1f\x7f-\x9f]/)
      expect(match![1].split(":")).toContain("i=42")
      expect(match![1].includes("e=1") ? Buffer.from(match![2], "base64").toString("utf8") : match![2]).toBe(expected)
    }
    notification!.notifyBell()
    expect(writes.at(-1)).toBe("\x07")
  } finally {
    instance.unmount()
    instance.cleanup()
  }
})
