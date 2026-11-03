import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { plugin } from "bun"

const mode = process.argv[2]
const loaded = new Set<string>()
plugin({
  name: "command-runner-load-boundary",
  setup(build) {
    build.onLoad({ filter: /[\\/]execa[\\/]/ }, (args) => {
      loaded.add(args.path)
      return { contents: readFileSync(args.path, "utf8"), loader: "js" }
    })
    if (mode === "node-which") {
      // Exercise the real non-Bun branch without changing the process global.
      build.onLoad({ filter: /src-claude[\\/]utils[\\/]which\.ts$/ }, async (args) => ({
        contents: `const Bun = undefined\n${await Bun.file(args.path).text()}`,
        loader: "ts",
      }))
    }
  },
})

const { execFileNoThrow, execFileNoThrowWithCwd, execSyncWithDefaults_DEPRECATED } =
  await import("../../src-claude/utils/execFileNoThrow")
const { which, whichSync } = await import("../../src-claude/utils/which")
assert.equal(loaded.size, 0, "importing command helpers must not load execa")
const missing = "stodex-missing-executable-8f70a57c"

if (mode === "node-which") {
  assert.equal(whichSync(missing), null)
  assert.equal(loaded.size, 0, "synchronous which must not load execa")
  assert.equal(await which(missing), null)
  assert.ok(loaded.size > 0, "the non-Bun async fallback must use real execa")
  const executable = process.platform === "win32" ? "where.exe" : "sh"
  assert.equal(await which(executable), whichSync(executable))
} else {
  assert.equal(await which(missing), Bun.which(missing))
  assert.equal(whichSync(missing), Bun.which(missing))
  assert.equal(await which(process.execPath), Bun.which(process.execPath))
  assert.equal(whichSync(process.execPath), Bun.which(process.execPath))
  assert.equal(loaded.size, 0, "Bun.which must keep its native path")

  if (mode === "sync") {
    // First use must synchronously load and execute the unchanged portable API.
    assert.equal(execSyncWithDefaults_DEPRECATED("echo Stodex-output"), "Stodex-output")
    assert.ok(loaded.size > 0)
    assert.equal(execSyncWithDefaults_DEPRECATED("echo Stodex-output", { stdio: "ignore" }), null)
    assert.equal(execSyncWithDefaults_DEPRECATED("echo Stodex-failure && exit 7"), "Stodex-failure")
    assert.equal(execSyncWithDefaults_DEPRECATED(missing), null)
    assert.equal(execSyncWithDefaults_DEPRECATED("echo Legacy-signature", new AbortController().signal, 5_000), "Legacy-signature")
    assert.equal(execSyncWithDefaults_DEPRECATED(`"${process.execPath}" -e "process.stdout.write(await Bun.stdin.text())"`, {
      input: "sync input\n正文",
      stdio: ["pipe", "pipe", "pipe"],
    }), "sync input\n正文")
    const controller = new AbortController()
    const reason = new Error("Cancelled before launch")
    controller.abort(reason)
    assert.throws(() => execSyncWithDefaults_DEPRECATED("echo unused", controller.signal, 5_000), reason)
    assert.throws(() => execSyncWithDefaults_DEPRECATED("echo unused", { abortSignal: controller.signal }), reason)
  } else {
    const directory = await mkdtemp(join(tmpdir(), "stodex-exec-lazy-"))
    try {
      const args = ["a b", "x&y", 'quote"suffix', "中文"]
      const output = await execFileNoThrowWithCwd(process.execPath, [
        "-e",
        "process.stdout.write(JSON.stringify({args:process.argv.slice(1),cwd:process.cwd(),env:process.env.STODEX_EXEC_SENTINEL,input:await Bun.stdin.text()}));process.stderr.write('diagnostic')",
        ...args,
      ], { cwd: directory, env: { STODEX_EXEC_SENTINEL: "fixture" }, input: "input\n正文" })
      assert.equal(output.code, 0)
      assert.equal(output.stderr, "diagnostic")
      assert.deepEqual(JSON.parse(output.stdout), { args, cwd: directory, env: "fixture", input: "input\n正文" })
      assert.ok(loaded.size > 0, "real execution must load execa")

      const failure = await execFileNoThrowWithCwd(process.execPath, ["-e", "console.log('out');console.error('err');process.exit(7)"])
      assert.equal(failure.code, 7)
      assert.equal(failure.stdout, "out")
      assert.equal(failure.stderr, "err")
      assert.match(failure.error ?? "", /exit code 7/)
      assert.deepEqual(await execFileNoThrow(process.execPath, ["-e", "console.log('out');console.error('err');process.exit(7)"], {
        useCwd: false,
        preserveOutputOnError: false,
      }), { code: 7, stdout: "", stderr: "" })
      const absent = await execFileNoThrowWithCwd(missing, [])
      assert.equal(absent.code, 1)
      assert.equal(absent.stdout, "")
      assert.ok(absent.error)

      if (process.platform === "win32") {
        const batch = join(directory, "command with spaces.cmd")
        await Bun.write(batch, "@echo off\r\necho %~1\r\n")
        assert.deepEqual(await execFileNoThrowWithCwd(batch, ["argument with spaces"]), {
          stdout: "argument with spaces",
          stderr: "",
          code: 0,
        })
      }

      const already = new AbortController()
      already.abort()
      const prevented = join(directory, "must-not-start")
      const beforeStart = await execFileNoThrowWithCwd(process.execPath, ["-e", "await Bun.write(process.argv[1], 'unexpected')", prevented], {
        abortSignal: already.signal,
      })
      assert.equal(beforeStart.code, 1)
      assert.match(beforeStart.error ?? "", /abort|cancel/i)
      assert.equal(await Bun.file(prevented).exists(), false)

      const timeout = await execFileNoThrowWithCwd(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { timeout: 100 })
      assert.equal(timeout.code, 1)
      assert.match(timeout.error ?? "", /timed out/)
      const controller = new AbortController()
      const started = join(directory, "started")
      const completed = join(directory, "must-not-complete")
      const pending = execFileNoThrowWithCwd(process.execPath, ["-e", "await Bun.write(process.argv[1], String(process.pid));setTimeout(async () => {await Bun.write(process.argv[2], 'unexpected');process.exit(0)}, 5000)", started, completed], {
        abortSignal: controller.signal,
        timeout: 10_000,
      })
      const deadline = Date.now() + 5_000
      while (!(await Bun.file(started).exists()) && Date.now() < deadline) await Bun.sleep(10)
      controller.abort()
      const cancelled = await pending
      assert.ok(await Bun.file(started).exists(), "abort must target a real running subprocess")
      assert.equal(cancelled.code, 1)
      assert.match(cancelled.error ?? "", /abort|cancel/i)
      const pid = Number(await Bun.file(started).text())
      assert.throws(() => process.kill(pid, 0), "cancelled subprocess must be reaped before resolving")
      assert.equal(await Bun.file(completed).exists(), false)
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  }
}
process.stdout.write(`EXEC_LAZY_OK ${mode}\n`)
