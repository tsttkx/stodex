import { expect, test } from "bun:test"
import { PassThrough } from "node:stream"
import { da1, decrqm, TerminalQuerier } from "../terminal-querier"

test("an earlier sentinel is not consumed by a later explicit DA1 query", async () => {
  const stdout = new PassThrough()
  const querier = new TerminalQuerier(stdout as unknown as NodeJS.WriteStream)
  const settled: string[] = []
  const unsupported = querier.send(decrqm(2026)).then((value) => {
    settled.push("unsupported")
    return value
  })
  const first = querier.flush().then(() => settled.push("first"))
  const explicit = querier.send(da1()).then((value) => {
    settled.push("explicit")
    return value
  })
  const second = querier.flush().then(() => settled.push("second"))
  querier.onResponse({ type: "da1", params: [1, 2] })
  await Promise.resolve()
  expect(settled).toEqual(["unsupported", "first"])
  querier.onResponse({ type: "da1", params: [3, 4] })
  await Promise.resolve()
  expect(settled).toEqual(["unsupported", "first", "explicit"])
  querier.onResponse({ type: "da1", params: [] })
  await Promise.all([first, second])
  expect(await unsupported).toBeUndefined()
  expect(await explicit).toEqual({ type: "da1", params: [3, 4] })
  expect(settled).toEqual(["unsupported", "first", "explicit", "second"])
  stdout.destroy()
})

test("an explicit DA1 before a sentinel receives its own response", async () => {
  const stdout = new PassThrough()
  const querier = new TerminalQuerier(stdout as unknown as NodeJS.WriteStream)
  const settled: string[] = []
  const explicit = querier.send(da1())
  const supported = querier.send(decrqm(2026))
  const unsupported = querier.send(decrqm(2027))
  const flushed = querier.flush().then(() => settled.push("flushed"))
  querier.onResponse({ type: "da1", params: [1] })
  expect(await explicit).toEqual({ type: "da1", params: [1] })
  expect(settled).toEqual([])
  querier.onResponse({ type: "decrpm", mode: 2026, status: 1 })
  expect(await supported).toEqual({ type: "decrpm", mode: 2026, status: 1 })
  querier.onResponse({ type: "da1", params: [] })
  await flushed
  expect(await unsupported).toBeUndefined()
  expect(settled).toEqual(["flushed"])
  stdout.destroy()
})
