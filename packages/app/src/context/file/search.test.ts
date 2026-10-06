import { expect, test } from "bun:test"
import { createLatestFileSearch } from "./search"

test("rapid typing only starts the last file query and preserves independent directory completion", async () => {
  const search = createLatestFileSearch()
  const calls: string[] = []
  const run = (text: string) => async () => {
    calls.push(text)
    return [text]
  }
  const first = search.run("file", run("a"))
  const second = search.run("file", run("ab"))
  const latest = search.run("file", run("abc"))
  const directories = search.run("directory", run("src"))
  expect(await first).toEqual([])
  expect(await second).toEqual([])
  expect(await latest).toEqual(["abc"])
  expect(await directories).toEqual(["src"])
  expect(calls).toEqual(["abc", "src"])
})

test("a superseded request receives abort and cannot publish a stale result", async () => {
  const search = createLatestFileSearch()
  const started = Promise.withResolvers<AbortSignal>()
  const old = Promise.withResolvers<string[]>()
  const first = search.run("file", (signal) => {
    started.resolve(signal)
    return old.promise
  })
  const signal = await started.promise
  const next = search.run("file", async () => ["new"])
  expect(signal.aborted).toBe(true)
  old.resolve(["old"])
  expect(await first).toEqual([])
  expect(await next).toEqual(["new"])
})

test("workspace disposal cancels queued searches and aborts active requests", async () => {
  const search = createLatestFileSearch()
  const started = Promise.withResolvers<AbortSignal>()
  const result = Promise.withResolvers<string[]>()
  const active = search.run("file", (signal) => {
    started.resolve(signal)
    return result.promise
  })
  const signal = await started.promise
  const queued = search.run("directory", async () => {
    throw new Error("Cancelled request must not start")
  })
  search.cancel()
  expect(signal.aborted).toBe(true)
  result.resolve(["old workspace"])
  expect(await active).toEqual([])
  expect(await queued).toEqual([])
})

test("a caller's abort signal reaches the request without affecting another lane", async () => {
  const search = createLatestFileSearch()
  const controller = new AbortController()
  const started = Promise.withResolvers<AbortSignal>()
  const result = Promise.withResolvers<string[]>()
  const request = search.run(
    "file",
    (signal) => {
      started.resolve(signal)
      return result.promise
    },
    controller.signal,
  )
  const signal = await started.promise
  controller.abort()
  expect(signal.aborted).toBe(true)
  result.resolve(["stale"])
  expect(await request).toEqual([])
  expect(await search.run("directory", async () => ["src/"])).toEqual(["src/"])
})
