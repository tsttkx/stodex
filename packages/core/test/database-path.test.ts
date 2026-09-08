import { describe, expect, test } from "bun:test"
import fs from "fs/promises"
import os from "os"
import path from "path"
import { Database } from "@opencode-ai/core/database/database"

describe("database path", () => {
  test("new installations use the Stodex database name", async () => {
    await using directory = await tempdir()

    expect(Database.path({ data: directory.path, channel: "local", configured: "" })).toBe(
      path.join(directory.path, "stodex-local.db"),
    )
    expect(Database.path({ data: directory.path, channel: "prod", configured: "" })).toBe(
      path.join(directory.path, "stodex.db"),
    )
  })

  test("existing legacy database remains in place until an explicit migration", async () => {
    await using directory = await tempdir()
    await Bun.write(path.join(directory.path, "opencode-local.db"), "legacy")

    expect(Database.path({ data: directory.path, channel: "local", configured: "" })).toBe(
      path.join(directory.path, "opencode-local.db"),
    )

    await Bun.write(path.join(directory.path, "stodex-local.db"), "current")
    expect(Database.path({ data: directory.path, channel: "local", configured: "" })).toBe(
      path.join(directory.path, "stodex-local.db"),
    )
  })

  test("explicit database paths keep their existing semantics", async () => {
    await using directory = await tempdir()
    const absolute = path.join(directory.path, "custom.db")

    expect(Database.path({ data: directory.path, configured: ":memory:" })).toBe(":memory:")
    expect(Database.path({ data: directory.path, configured: absolute })).toBe(absolute)
    expect(Database.path({ data: directory.path, configured: "custom.db" })).toBe(absolute)
    expect(Database.path({ data: directory.path, channel: "preview/channel", configured: "" })).toBe(
      path.join(directory.path, "stodex-preview-channel.db"),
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
