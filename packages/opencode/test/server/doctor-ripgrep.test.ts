import { afterAll, afterEach, expect, test } from "bun:test"
import { chmod, copyFile, mkdir } from "node:fs/promises"
import path from "node:path"
import { Server } from "../../src/server/server"
import { resetDatabase } from "../fixture/db"
import { disposeAllInstances, tmpdir } from "../fixture/fixture"

const executable = process.platform === "win32" ? "rg.exe" : "rg"
const fixture = tmpdir({
  init: async (directory) => {
    const binary = path.join(directory, executable)
    const source = path.join(directory, "rg.ts")
    const mode = path.join(directory, "mode")
    const marker = path.join(directory, "pid")
    await Bun.write(
      source,
      `
      const mode = await Bun.file(${JSON.stringify(mode)}).text()
      if (mode === "hang") {
        await Bun.write(${JSON.stringify(marker)}, String(process.pid))
        setInterval(() => {}, 1000)
      } else {
        if (mode !== "empty") console.log("ripgrep 15.1.0")
        process.exit(mode === "failure" ? 2 : 0)
      }
    `,
    )
    const build = Bun.spawn([process.execPath, "build", "--compile", "--outfile", binary, source], {
      stdout: "pipe",
      stderr: "pipe",
      timeout: 30_000,
    })
    const [code, stdout, stderr] = await Promise.all([
      build.exited,
      new Response(build.stdout).text(),
      new Response(build.stderr).text(),
    ])
    if (code !== 0) throw new Error(`Could not build diagnostic process fixture: ${stdout}\n${stderr}`)
    return { binary, mode, marker }
  },
})

afterAll(async () => (await fixture)[Symbol.asyncDispose]())
afterEach(async () => {
  await disposeAllInstances()
  await resetDatabase()
})

for (const kind of ["corrupt", "wrong-program"] as const) {
  test(`doctor rejects a ${kind} executable found as ripgrep`, async () => {
    await using tmp = await tmpdir({ config: { formatter: false, lsp: false } })
    const bin = path.join(tmp.path, "bin")
    await mkdir(bin)
    const file = path.join(bin, executable)
    if (kind === "corrupt") await Bun.write(file, "not an executable")
    if (kind === "wrong-program") await copyFile(process.execPath, file)
    await chmod(file, 0o755)
    const previous = process.env.PATH
    process.env.PATH = bin + path.delimiter + (previous ?? "")
    try {
      const response = await Server.Default().app.request("/config/doctor", {
        headers: { "x-opencode-directory": tmp.path },
      })
      const body = await response.json()
      expect(response.status, JSON.stringify(body)).toBe(200)
      expect(body.ripgrepStatus.systemPath).toBe(file)
      expect(body.ripgrepStatus.working).toBe(false)
    } finally {
      if (previous === undefined) delete process.env.PATH
      else process.env.PATH = previous
    }
  }, 30_000)
}

for (const mode of ["success", "failure", "empty", "hang"] as const) {
  test(`doctor validates ripgrep ${mode} without hanging`, async () => {
    const processFixture = await fixture
    await using tmp = await tmpdir({ config: { formatter: false, lsp: false } })
    await Bun.write(processFixture.extra.mode, mode)
    const previous = process.env.PATH
    process.env.PATH = processFixture.path + path.delimiter + (previous ?? "")
    try {
      const started = performance.now()
      const response = await Server.Default().app.request("/config/doctor", {
        headers: { "x-opencode-directory": tmp.path },
      })
      const body = await response.json()
      expect(response.status, JSON.stringify(body)).toBe(200)
      expect(body.ripgrepStatus.systemPath).toBe(processFixture.extra.binary)
      expect(body.ripgrepStatus.working).toBe(mode === "success")
      if (mode === "hang") {
        expect(performance.now() - started).toBeLessThan(12_000)
        const pid = Number(await Bun.file(processFixture.extra.marker).text())
        expect(Number.isSafeInteger(pid) && pid > 0).toBe(true)
        expect(() => process.kill(pid, 0)).toThrow()
      }
    } finally {
      if (previous === undefined) delete process.env.PATH
      else process.env.PATH = previous
    }
  }, 30_000)
}
