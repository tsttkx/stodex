import { expect, test } from "bun:test"
import { rename } from "node:fs/promises"
import path from "node:path"
import { tmpdir } from "./fixture/tmpdir"
import { startupEnvironment } from "./fixture/startup-environment"

test.each(["source", "browser-split", "native"] as const)(
  "%s Hook defers HTTP transport and retains POST and cancellation",
  async (mode) => {
    await using temporary = await tmpdir()
    const env = await startupEnvironment(temporary.path)
    const fixture = path.join(import.meta.dir, "fixture/hook-http-startup.ts")
    if (mode !== "source") {
      const build = Bun.spawn(
        [
          process.execPath,
          path.join(import.meta.dir, "fixture/startup-build.ts"),
          JSON.stringify({
            tool: "hook",
            mode: mode === "native" ? "release" : "host",
            outdir: path.join(temporary.path, "build"),
          }),
        ],
        {
          env,
          stdout: "pipe",
          stderr: "pipe",
          signal: AbortSignal.timeout(90_000),
        },
      )
      const [code, stdout, stderr] = await Promise.all([
        build.exited,
        new Response(build.stdout).text(),
        new Response(build.stderr).text(),
      ])
      expect(code, stderr || stdout).toBe(0)
      // Exercise dynamic chunks after the artifact directory moves, from an unrelated cwd.
      await rename(path.join(temporary.path, "build"), path.join(temporary.path, "relocated"))
    }
    const child = Bun.spawn(
      mode === "native"
        ? [path.join(temporary.path, "relocated", process.platform === "win32" ? "hook.exe" : "hook")]
        : [
            process.execPath,
            mode === "source" ? fixture : path.join(temporary.path, "relocated", "hook-http-startup.js"),
          ],
      {
        cwd: temporary.path,
        env: {
          ...env,
          STODEX_HOOK_COMPILED_FIXTURE: mode === "source" ? "0" : "1",
          STODEX_HOOK_TRANSPORT_STAGE: "before",
          STODEX_HOOK_TRANSPORT_LOADED: "0",
        },
        stdout: "pipe",
        stderr: "pipe",
        timeout: 45_000,
      },
    )
    const [code, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ])
    expect(code, stderr).toBe(0)
    expect(stdout).toContain("HOOK_LAZY_BOUNDARY_OK")
  },
  120_000,
)
