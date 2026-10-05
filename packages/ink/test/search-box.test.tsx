import { expect, test } from "bun:test"
import { PassThrough } from "node:stream"
import chalk from "chalk"
import { renderSync } from "../src/index"
import instances from "../src/core/instances"
import type { Frame } from "../src/core/frame"
import { cellAt, type StylePool } from "../src/core/screen"
import { SearchBox } from "../src/theme/SearchBox"

test.each(["😀", "👨‍👩‍👧‍👦", "e\u0301", "🇨🇳"])("search cursor renders %s as one complete cell", async (text) => {
  const level = chalk.level
  chalk.level = 1
  const stdout = Object.assign(new PassThrough(), { columns: 40, rows: 10, isTTY: true })
  const stdin = Object.assign(new PassThrough(), {
    isTTY: true,
    setRawMode: () => stdin,
    ref: () => stdin,
    unref: () => stdin,
  })
  const view = (query: string, offset: number, placeholder = "Search") => (
    <SearchBox query={query} cursorOffset={offset} placeholder={placeholder} isFocused isTerminalFocused borderless />
  )
  const instance = renderSync(view(`a${text}b`, 1), {
    stdout: stdout as unknown as NodeJS.WriteStream,
    stdin: stdin as unknown as NodeJS.ReadStream,
    patchConsole: false,
  })
  const ink = instances.get(stdout as unknown as NodeJS.WriteStream) as unknown as {
    frontFrame: Frame
    stylePool: StylePool
  }
  const row = () => Array.from({ length: 40 }, (_, x) => cellAt(ink.frontFrame.screen, x, 0)?.char ?? "")
  try {
    await Bun.sleep(30)
    expect(row()).toContain(text)
    expect(row().join("")).toContain(`a${text}b`)
    expect(
      ink.stylePool
        .get(cellAt(ink.frontFrame.screen, 3, 0)!.styleId)
        .map((style) => style.code)
        .join(""),
    ).toContain("\x1b[7m")
    instance.rerender(view("", 0, `${text}search`))
    await Bun.sleep(30)
    expect(row()).toContain(text)
    expect(row().join("")).toContain(`${text}search`)
  } finally {
    chalk.level = level
    instance.unmount()
    instance.cleanup()
  }
})
