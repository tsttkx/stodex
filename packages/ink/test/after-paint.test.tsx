import { expect, test } from "bun:test"
import { PassThrough, Writable } from "node:stream"
import { Box, Text, instances, renderSync, useAfterPaint } from "../src/index"

function Probe(props: { label: string; onPaint: (label: string) => void }) {
  const ref = useAfterPaint(() => props.onPaint(props.label))
  return <Box ref={ref}><Text>{props.label}</Text></Box>
}

test("paint acknowledgement follows terminal writes, pause/resume, clipping and ref reattachment", async () => {
  const stdout = Object.assign(new PassThrough(), { columns: 80, rows: 8, isTTY: true })
  const stdin = Object.assign(new PassThrough(), { isTTY: false })
  stdout.resume()
  const paints: string[] = []
  const view = (label: string, hidden = false, clipped = false) => (
    <Box height={2} overflow="hidden" flexDirection="column">
      {clipped ? <Box height={3} flexShrink={0}><Text>above</Text></Box> : null}
      {hidden ? null : <Probe label={label} onPaint={(value) => paints.push(value)} />}
    </Box>
  )
  const instance = renderSync(view("first"), { stdout: stdout as unknown as NodeJS.WriteStream,
    stdin: stdin as unknown as NodeJS.ReadStream, patchConsole: false, exitOnCtrlC: false })
  const ink = instances.get(stdout as unknown as NodeJS.WriteStream)!
  try {
    ink.onRender()
    await Bun.sleep(30)
    expect(paints).toContain("first")
    ink.pause()
    instance.rerender(view("paused"))
    await Bun.sleep(60)
    expect(paints).not.toContain("paused")
    ink.resume()
    await Bun.sleep(30)
    expect(paints).toContain("paused")
    instance.rerender(view("clipped", false, true))
    await Bun.sleep(60)
    expect(paints).not.toContain("clipped")
    instance.rerender(view("hidden", true))
    await Bun.sleep(60)
    expect(paints).not.toContain("hidden")
    instance.rerender(view("reattached"))
    await Bun.sleep(60)
    expect(paints).toContain("reattached")
  } finally {
    instance.unmount()
    instance.cleanup()
    stdout.destroy()
    stdin.destroy()
  }
})

test("buffered writes cannot acknowledge later no-diff frames or unmounted elements early", async () => {
  const pending: Array<(error?: Error | null) => void> = []
  const output = { blocked: false }
  const stdout = Object.assign(new Writable({ write(_chunk, _encoding, callback) {
    if (output.blocked) { pending.push(callback); return }
    callback()
  } }), { columns: 80, rows: 8, isTTY: true })
  const stdin = Object.assign(new PassThrough(), { isTTY: false })
  const paints: string[] = []
  const view = (label: string) => <Probe label={label} onPaint={(value) => paints.push(value)} />
  const instance = renderSync(view("first"), { stdout: stdout as unknown as NodeJS.WriteStream,
    stdin: stdin as unknown as NodeJS.ReadStream, patchConsole: false, exitOnCtrlC: false })
  const ink = instances.get(stdout as unknown as NodeJS.WriteStream)!
  const drain = () => { output.blocked = false; pending.splice(0).forEach((callback) => callback()) }
  try {
    ink.onRender()
    await Bun.sleep(30)
    expect(paints).toContain("first")
    output.blocked = true
    instance.rerender(view("buffered"))
    await Bun.sleep(60)
    ink.onRender()
    await Bun.sleep(30)
    expect(paints).not.toContain("buffered")
    drain()
    await Bun.sleep(30)
    expect(paints).toContain("buffered")
    output.blocked = true
    instance.rerender(view("removed"))
    await Bun.sleep(60)
    instance.rerender(<Text>gone</Text>)
    await Bun.sleep(60)
    drain()
    await Bun.sleep(30)
    expect(paints).not.toContain("removed")
  } finally {
    drain()
    instance.unmount()
    instance.cleanup()
    stdout.destroy()
    stdin.destroy()
  }
})
