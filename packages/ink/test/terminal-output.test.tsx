import { expect, test } from "bun:test"
import { PassThrough } from "node:stream"
import { fileURLToPath } from "node:url"
import { AlternateScreen, instances, renderSync, Text } from "../src/index"
import { ENTER_ALT_SCREEN, EXIT_ALT_SCREEN } from "../src/core/termio/dec"
import { CURSOR_HOME, ERASE_SCREEN } from "../src/core/termio/csi"
import { LogUpdate } from "../src/core/log-update"
import { emptyFrame, type Frame } from "../src/core/frame"
import Output from "../src/core/output"
import { createScreen, StylePool, CharPool, HyperlinkPool } from "../src/core/screen"

test.each([false, true])("restores the editor's destination screen before repainting (fullscreen=%s)", (fullscreen) => {
  const stdout = Object.assign(new PassThrough(), { columns: 80, rows: 24, isTTY: true })
  const stdin = Object.assign(new PassThrough(), { isTTY: false })
  const writes: string[] = []
  stdout.on("data", chunk => writes.push(chunk.toString()))
  const view = <Text>原来的历史</Text>
  const root = renderSync(fullscreen ? <AlternateScreen>{view}</AlternateScreen> : view, {
    stdout: stdout as unknown as NodeJS.WriteStream,
    stdin: stdin as unknown as NodeJS.ReadStream,
    patchConsole: false,
    exitOnCtrlC: false,
  })
  try {
    const ink = instances.get(stdout as unknown as NodeJS.WriteStream)!
    ink.enterAlternateScreen()
    // Real terminal editors may leave their own alternate buffer and print an
    // exit message. Neither cursor nor visible cells are trusted at this point.
    stdout.write(ENTER_ALT_SCREEN + "编辑中" + EXIT_ALT_SCREEN + "\x1b[12;20H编辑器退出")
    writes.length = 0
    ink.exitAlternateScreen()
    const output = writes.join("")
    const restored = output.indexOf(fullscreen ? ENTER_ALT_SCREEN : EXIT_ALT_SCREEN)
    expect(restored).toBeGreaterThanOrEqual(0)
    const destination = output.slice(restored)
    expect(destination.indexOf(ERASE_SCREEN)).toBeGreaterThanOrEqual(0)
    expect(destination.indexOf(CURSOR_HOME)).toBeGreaterThanOrEqual(0)
    expect(destination.indexOf("原来的历史")).toBeGreaterThan(destination.indexOf(CURSOR_HOME))
    expect(destination).not.toContain("\x1b[3J")
  } finally {
    root.unmount()
    root.cleanup()
    stdout.destroy()
    stdin.destroy()
  }
})

test("process exit synchronously flushes terminal cleanup to its own stdout", async () => {
  const child = Bun.spawn([process.execPath, fileURLToPath(new URL("./fixtures/exit-output.tsx", import.meta.url))], {
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  })
  try {
    const [output, error, code] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ])
    expect(code).toBe(0)
    expect(error).toBe("")
    expect(output).toContain("ExitCleanup")
    expect(output).toContain("\x1b[>4m")
    expect(output).toContain("\x1b[<u")
    expect(output).toContain("\x1b]9;4;0;\x07")
  } finally {
    if (child.exitCode === null) child.kill()
    await child.exited
  }
})

test.each([0, 1, 3])("shrinking to %i rows erases removed wide text without rewriting its halves", (remaining) => {
  const styles = new StylePool()
  const chars = new CharPool()
  const links = new HyperlinkPool()
  const log = new LogUpdate({ isTTY: true, stylePool: styles })
  const frame = (height: number, y: number): Frame => {
    const output = new Output({ width: 20, height, stylePool: styles, screen: createScreen(20, height, styles, chars, links) })
    if (height) output.write(0, 0, Array(height).fill("配对实验").join("\n"))
    return { screen: output.get(), viewport: { width: 20, height: 10 }, cursor: { x: 0, y, visible: false } }
  }
  const before = remaining === 0 ? 1 : 4
  for (const fullscreen of [false, true]) {
    const cursor = fullscreen ? 0 : before
    const patches = log.render(frame(before, cursor), frame(remaining, remaining), fullscreen)
    const erase = patches.findIndex(patch => patch.type === "clear")
    expect(patches[erase]).toEqual({ type: "clear", count: before - remaining })
    const movement = patches.slice(0, erase).reduce((dy, patch) => dy + (patch.type === "cursorMove" ? patch.y : 0), 0)
    expect(cursor + movement).toBe(before - 1)
    expect(patches.filter(patch => patch.type === "stdout" && patch.content.includes(" "))).toHaveLength(0)
  }
})

for (const glyph of ["中", "😀", "🇨🇳", "👨‍👩‍👧", "👍🏽", "❤️", "1️⃣"]) {
  test(`terminal output preserves ${glyph} at the right edge on initial and updated frames`, () => {
    const styles = new StylePool()
    const chars = new CharPool()
    const links = new HyperlinkPool()
    const log = new LogUpdate({ isTTY: true, stylePool: styles })
    const frame = (text: string): Frame => {
      const output = new Output({
        width: 8,
        height: 1,
        stylePool: styles,
        screen: createScreen(8, 1, styles, chars, links),
      })
      output.write(0, 0, text)
      return { screen: output.get(), viewport: { width: 8, height: 5 }, cursor: { x: 0, y: 1, visible: false } }
    }
    for (const previous of [emptyFrame(5, 8, styles, chars, links), frame("123456xx")]) {
      const patches = log.render(previous, frame("123456" + glyph))
      expect(
        patches
          .filter((patch) => patch.type === "stdout")
          .map((patch) => patch.content)
          .join(""),
      ).toContain(glyph)
      // CHA cannot represent the pending-wrap column just beyond the viewport.
      expect(patches.filter((patch) => patch.type === "cursorTo").every((patch) => patch.col <= 8)).toBe(true)
    }
    const cleared = log.render(frame("123456" + glyph), frame("123456xy"))
    expect(
      cleared
        .filter((patch) => patch.type === "stdout")
        .map((patch) => patch.content)
        .join(""),
    ).toBe("xy\n")
  })
}

test("unmount resets terminal modes on the configured output stream", async () => {
  const stdout = Object.assign(new PassThrough(), { columns: 80, rows: 24, isTTY: true })
  const stdin = Object.assign(new PassThrough(), { isTTY: false })
  const writes: string[] = []
  stdout.on("data", (chunk) => writes.push(chunk.toString()))
  const instance = renderSync(<Text>Finished</Text>, {
    stdout: stdout as unknown as NodeJS.WriteStream,
    stdin: stdin as unknown as NodeJS.ReadStream,
    patchConsole: false,
    exitOnCtrlC: false,
  })
  try {
    writes.length = 0
    instance.unmount()
    await instance.waitUntilExit()
    expect(writes.join("")).toContain("\x1b[>4m")
    expect(writes.join("")).toContain("\x1b[<u")
    expect(writes.join("")).toContain("\x1b]9;4;0;\x07")
  } finally {
    instance.unmount()
    instance.cleanup()
    stdout.destroy()
    stdin.destroy()
  }
})
