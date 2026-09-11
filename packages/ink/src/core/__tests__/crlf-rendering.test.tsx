import { expect, test } from "bun:test"
import chalk from "chalk"
import { PassThrough } from "node:stream"
import React from "react"
import { renderSync } from "../../index.js"
import Box from "../../components/Box.js"
import Text from "../../components/Text.js"
import { Ansi } from "../Ansi.js"
import type { Frame } from "../frame.js"
import instances from "../instances.js"
import { cellAt } from "../screen.js"

test.each(["plain", "segments", "ansi"] as const)("CRLF preserves paragraph spacing, styles and soft wraps for %s text", async (kind) => {
  const level = chalk.level
  chalk.level = 1
  const stdout = Object.assign(new PassThrough(), { columns: 100, rows: 30, isTTY: true })
  const stdin = Object.assign(new PassThrough(), { isTTY: true, setRawMode: () => stdin, ref: () => stdin, unref: () => stdin })
  const view = (newline: string, width: number, wrap: "wrap" | "wrap-trim") => (
    <Box width={width}>
      {kind === "plain" ? (
        <Text wrap={wrap}>{["START", "abcdefghijklmnopqr", "", "中文段落结束", "END", ""].join(newline)}</Text>
      ) : kind === "segments" ? (
        <Text wrap={wrap}>
          <Text color="ansi:red">START{newline.slice(0, -1)}</Text>
          <Text color="ansi:green">{newline.slice(-1)}abcdefghijklmnopqr</Text>
          {newline + newline}
          <Text bold color="ansi:blue">中文段落结束{newline}END{newline}</Text>
        </Text>
      ) : (
        <Text wrap={wrap}><Ansi>{`\u001b[31mSTART${newline}abcdefghijklmnopqr\u001b[39m${newline}${newline}\u001b[32m中文段落结束${newline}END\u001b[39m${newline}`}</Ansi></Text>
      )}
    </Box>
  )
  const instance = renderSync(view("\n", 10, "wrap"), {
    stdout: stdout as unknown as NodeJS.WriteStream,
    stdin: stdin as unknown as NodeJS.ReadStream,
    patchConsole: false,
  })
  const ink = instances.get(stdout as unknown as NodeJS.WriteStream) as unknown as { frontFrame: Frame }
  const snapshot = () => {
    const screen = ink.frontFrame.screen
    return {
      width: screen.width,
      height: screen.height,
      cells: Array.from({ length: screen.width * screen.height }, (_, index) => cellAt(screen, index % screen.width, Math.floor(index / screen.width))),
      softWrap: Array.from(screen.softWrap),
    }
  }
  try {
    for (const wrap of ["wrap", "wrap-trim"] as const) {
      for (const width of [10, 100, 10]) {
        instance.rerender(view("\n", width, wrap))
        await Bun.sleep(50)
        const lf = snapshot()
        instance.rerender(view("\r\n", width, wrap))
        await Bun.sleep(50)
        expect(snapshot()).toEqual(lf)
        const screen = ink.frontFrame.screen
        const lines = Array.from({ length: screen.height }, (_, row) =>
          Array.from({ length: screen.width }, (_, column) => cellAt(screen, column, row)?.char ?? "").join("").trimEnd(),
        )
        expect(lines.slice(0, width === 10 ? 8 : 6)).toEqual(width === 10
          ? ["START", "abcdefghij", "klmnopqr", "", "中文段落结", "束", "END", ""]
          : ["START", "abcdefghijklmnopqr", "", "中文段落结束", "END", ""])
        expect(Array.from(screen.softWrap).slice(0, width === 10 ? 8 : 6)).toEqual(width === 10
          ? [0, 0, 10, 0, 0, 10, 0, 0]
          : [0, 0, 0, 0, 0, 0])
      }
    }
  } finally {
    chalk.level = level
    instance.unmount()
    instance.cleanup()
  }
})
