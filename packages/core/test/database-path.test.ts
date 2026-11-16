import { describe, expect, test } from "bun:test"
import fs from "fs/promises"
import os from "os"
import path from "path"
import { Database } from "@stodex-ai/core/database/database"

describe("database path", () => {
  test("new installations use the Stodex database name", async () => {
    await using directory = await tempdir()

    expect(Database.path({ data: directory.path, channel: "local", configured: "" })).toBe(
      path.join(directory.path, "stodex.db"),
    )
    expect(Database.path({ data: directory.path, channel: "prod", configured: "" })).toBe(
      path.join(directory.path, "stodex.db"),
    )
  })

  test.each([
    { channel: "prod", disableChannel: false, suffix: "" },
    { channel: "local", disableChannel: false, suffix: "-local" },
    { channel: "preview/channel", disableChannel: false, suffix: "-preview-channel" },
    { channel: "preview", disableChannel: true, suffix: "" },
  ])(
    "ignores an old database for $channel (disableChannel=$disableChannel)",
    async ({ channel, disableChannel, suffix }) => {
      await using directory = await tempdir()
      const old = path.join(directory.path, `opencode${suffix}.db`)
      const current = path.join(directory.path, "stodex.db")
      await Bun.write(old, "old database")
      expect(Database.path({ data: directory.path, channel, disableChannel, configured: "" })).toBe(current)
      expect(await Bun.file(current).exists()).toBe(false)
      await Bun.write(current, "current database")
      expect(Database.path({ data: directory.path, channel, disableChannel, configured: "" })).toBe(current)
      expect(await Bun.file(old).text()).toBe("old database")
    },
  )

  test("explicit database paths keep their existing semantics", async () => {
    await using directory = await tempdir()
    const absolute = path.join(directory.path, "custom.db")

    expect(Database.path({ data: directory.path, configured: ":memory:" })).toBe(":memory:")
    expect(Database.path({ data: directory.path, configured: absolute })).toBe(absolute)
    expect(Database.path({ data: directory.path, configured: "custom.db" })).toBe(absolute)
    expect(Database.path({ data: directory.path, channel: "preview/channel", configured: "" })).toBe(
      path.join(directory.path, "stodex.db"),
    )
    expect(Database.path({ data: directory.path, channel: "preview", configured: "", disableChannel: true })).toBe(
      path.join(directory.path, "stodex.db"),
    )
  })
})

async function tempdir() {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "stodex-database-path-"))
  return {
    path: directory,
    async [Symbol.asyncDispose]() {
      await fs.rm(directory, { recursive: true, force: true })
    },
  }
}
