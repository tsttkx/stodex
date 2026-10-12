import { PassThrough } from "node:stream"
import { writeHeapSnapshot } from "node:v8"
import { heapStats } from "bun:jsc"

if (process.env.STODEX_MEMORY_PRELOAD === "1") {
  const { preload } = await import("../../../stodex/src/cli/tui/layer")
  await preload(process.env.STODEX_CONFIG_DIR)
}
const React = await import("react")
const { renderSync, Box, Text } = await import("@anthropic/ink")
const stdout = Object.assign(new PassThrough(), { columns: 100, rows: 30, isTTY: true })
const stdin = Object.assign(new PassThrough(), { isTTY: false })
stdout.resume()
function Content({ tick }: { tick: number }) {
  return <Box flexDirection="column">{Array.from({ length: 20 }, (_, index) => <Text key={index}>Idle transcript {index} tick {tick}</Text>)}</Box>
}
const instance = renderSync(<Content tick={0} />, {
  stdout: stdout as unknown as NodeJS.WriteStream,
  stdin: stdin as unknown as NodeJS.ReadStream,
  patchConsole: false,
  exitOnCtrlC: false,
})
const samples = []
const renders = Number(process.env.STODEX_MEMORY_RENDERS ?? 500)
try {
  for (let batch = 0; batch < 4; batch++) {
    for (let tick = 0; tick < renders; tick++) {
      instance.rerender(<Content tick={batch * renders + tick + 1} />)
      await Bun.sleep(0)
    }
    Bun.gc(true)
    samples.push({ renders: (batch + 1) * renders, measures: performance.getEntriesByType("measure").length, heap: heapStats().heapSize, rss: process.memoryUsage().rss })
  }
  console.log(JSON.stringify({ env: process.env.NODE_ENV, samples, names: performance.getEntriesByType("measure").slice(0, 20).map(entry => entry.name) }))
  if (process.env.STODEX_MEMORY_SNAPSHOT) writeHeapSnapshot(process.env.STODEX_MEMORY_SNAPSHOT)
} finally {
  instance.unmount()
  instance.cleanup()
  stdout.destroy()
  stdin.destroy()
}
process.exit(0)
