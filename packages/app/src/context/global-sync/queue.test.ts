import { describe, expect, test } from "bun:test"
import { createRefreshQueue } from "./queue"
import { directoryKey } from "./utils"

const tick = () => new Promise((resolve) => setTimeout(resolve, 10))

describe("createRefreshQueue", () => {
  test("disposing during bootstrap drops pending work and rejects later scheduling", async () => {
    const started = Promise.withResolvers<void>()
    const finish = Promise.withResolvers<void>()
    const calls: string[] = []
    const queue = createRefreshQueue({
      paused: () => false,
      bootstrap: async () => {
        calls.push("root")
        started.resolve()
        await finish.promise
      },
      bootstrapInstance: (directory) => {
        calls.push(directory)
      },
    })
    queue.refresh()
    await started.promise
    queue.push("/pending")
    queue.dispose()
    finish.resolve()
    await tick()
    expect(calls).toEqual(["root"])
    queue.push("/late")
    queue.refresh()
    await tick()
    expect(calls).toEqual(["root"])
  })

  test("clears queued directories by normalized key", async () => {
    const calls: string[] = []
    const queue = createRefreshQueue({
      paused: () => false,
      key: directoryKey,
      bootstrap: async () => {},
      bootstrapInstance: (directory) => {
        calls.push(directory)
      },
    })

    queue.push("C:\\tmp\\demo")
    queue.clear("C:/tmp/demo")

    await tick()

    expect(calls).toEqual([])
    queue.dispose()
  })

  test("passes the original directory to bootstrapInstance", async () => {
    const calls: string[] = []
    const queue = createRefreshQueue({
      paused: () => false,
      key: directoryKey,
      bootstrap: async () => {},
      bootstrapInstance: (directory) => {
        calls.push(directory)
      },
    })

    queue.push("C:\\tmp\\demo")

    await tick()

    expect(calls).toEqual(["C:\\tmp\\demo"])
    queue.dispose()
  })
})
