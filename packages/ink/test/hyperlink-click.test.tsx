import { expect, test } from "bun:test"
import { PassThrough } from "node:stream"
import { AlternateScreen, instances, renderSync, Text, useInput } from "../src/index"
import { hasSelection } from "../src/core/selection"

test("a terminal-owned Web UI click cannot reuse a previous press to open a second tab", async () => {
  const url = "http://127.0.0.1:57468/session/example"
  const stdout = Object.assign(new PassThrough(), { columns: 60, rows: 10, isTTY: true })
  const stdin = Object.assign(new PassThrough(), {
    isTTY: true,
    setRawMode: () => stdin,
    ref: () => stdin,
    unref: () => stdin,
  })
  const output = stdout as unknown as NodeJS.WriteStream
  function Welcome() {
    useInput(() => {})
    return (
      <AlternateScreen>
        <Text>Web UI  <ink-link href={url}>http://127.0.0.1:57468</ink-link></Text>
      </AlternateScreen>
    )
  }
  const view = renderSync(<Welcome />, {
    stdout: output,
    stdin: stdin as unknown as NodeJS.ReadStream,
    patchConsole: false,
  })
  const opened: string[] = []
  const termProgram = process.env.TERM_PROGRAM
  try {
    // Exercise Windows Terminal behavior even when the suite runs inside VS Code.
    process.env.TERM_PROGRAM = "Windows_Terminal"
    const ink = instances.get(output)!
    ink.onHyperlinkClick = (value) => opened.push(value)
    await Bun.sleep(40)
    expect(ink.getHyperlinkAt(9, 0)).toBe(url)

    // Ordinary click on the label leaves an anchor in the selection.
    // Windows Terminal handles Ctrl+click and sends only its release.
    stdin.write("\x1b[<0;2;1M\x1b[<0;2;1m\x1b[<16;10;1m")
    await Bun.sleep(650)
    expect(opened).toEqual([])

    // A Stodex-owned single click still opens the full destination once.
    stdin.write("\x1b[<0;10;1M\x1b[<0;10;1m")
    await Bun.sleep(650)
    expect(opened).toEqual([url])

    // A duplicate release is harmless, even after the opener has fired.
    stdin.write("\x1b[<0;10;1m")
    await Bun.sleep(650)
    expect(opened).toEqual([url])

    // Double-clicking a URL selects text and cancels the pending open.
    stdin.write("\x1b[<0;10;1M\x1b[<0;10;1m\x1b[<0;10;1M\x1b[<0;10;1m")
    await Bun.sleep(650)
    expect(hasSelection(ink.selection)).toBe(true)
    expect(opened).toEqual([url])
  } finally {
    if (termProgram === undefined) delete process.env.TERM_PROGRAM
    else process.env.TERM_PROGRAM = termProgram
    view.unmount()
    view.cleanup()
  }
})
