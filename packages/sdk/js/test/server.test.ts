import { describe, expect, test } from "bun:test"
import { mkdtemp, rm, chmod } from "node:fs/promises"
import { tmpdir } from "node:os"
import { delimiter, join } from "node:path"

describe.each(["v1", "v2"])("%s server startup", (version) => {
  test.each(["opencode server listening", "opencode server listening on http://127.0.0.1:4"])(
    "waits for the complete listening line after %s",
    async (prefix) => {
      const directory = await mkdtemp(join(tmpdir(), "stodex-sdk-startup-"))
      const previous = process.env.PATH
      const module = await import(version === "v1" ? "../src/server" : "../src/v2/server")
      const line = "opencode server listening on http://127.0.0.1:4096"
      await Bun.write(join(directory, "server.ts"), `
        process.stderr.write("startup diagnostic without newline")
        await Bun.sleep(30)
        process.stdout.write(${JSON.stringify(prefix)})
        await Bun.sleep(100)
        process.stderr.write("interleaved diagnostic")
        await Bun.sleep(30)
        process.stdout.write(${JSON.stringify(line.slice(prefix.length) + "\r\n")})
        setInterval(() => {}, 1000)
      `)
      const executable = join(directory, process.platform === "win32" ? "opencode.cmd" : "opencode")
      await Bun.write(executable, process.platform === "win32"
        ? `@echo off\r\n"${process.execPath}" "${join(directory, "server.ts")}"\r\n`
        : `#!/bin/sh\nexec '${process.execPath.replaceAll("'", "'\\''")}' '${join(directory, "server.ts").replaceAll("'", "'\\''")}'\n`)
      await chmod(executable, 0o755)
      process.env.PATH = `${directory}${delimiter}${previous ?? ""}`
      let server: Awaited<ReturnType<typeof module.createOpencodeServer>> | undefined
      try {
        server = await module.createOpencodeServer({ timeout: 5000 })
        expect(server.url).toBe("http://127.0.0.1:4096")
      } finally {
        server?.close()
        if (previous === undefined) delete process.env.PATH
        else process.env.PATH = previous
        await rm(directory, { recursive: true, force: true })
      }
    },
    10_000,
  )
})
