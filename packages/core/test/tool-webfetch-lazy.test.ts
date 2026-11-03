import { expect, test } from "bun:test"
import path from "node:path"
import { tmpdir } from "./fixture/tmpdir"
import { startupEnvironment } from "./fixture/startup-environment"

test.each([{ args: [] }, { args: ["--helpers"] }])(
  "fresh webfetch import keeps converters deferred before first use: %j",
  async ({ args }) => {
    await using temp = await tmpdir()
    const child = Bun.spawn([process.execPath, "test/fixtures/webfetch-lazy.ts", ...args], {
      cwd: path.resolve(import.meta.dir, ".."),
      env: await startupEnvironment(temp.path),
      stdout: "pipe",
      stderr: "pipe",
      signal: AbortSignal.timeout(15_000),
    })
    const [code, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ])
    if (code !== 0) throw new Error(stderr || stdout)
    expect(stdout).toContain(args.length ? "WEBFETCH_SYNC_HELPERS_OK" : "WEBFETCH_LAZY_REGISTRATION_OK")
  },
  20_000,
)

test.each(["host", "release"] as const)(
  "%s bundle defers converters for first tool execution and synchronous helpers",
  async (mode) => {
    await using temp = await tmpdir()
    const env = await startupEnvironment(temp.path)
    // Build each set of conditions in a fresh process. Reusing Bun's builder
    // for these variants can report "Unexpected reading file" for valid inputs.
    const build = Bun.spawn(
      [
        process.execPath,
        path.join(import.meta.dir, "fixture/startup-build.ts"),
        JSON.stringify({
          tool: "webfetch",
          mode,
          outdir: temp.path,
        }),
      ],
      {
        env,
        stdout: "pipe",
        stderr: "pipe",
        signal: AbortSignal.timeout(90_000),
      },
    )
    const [buildCode, buildOutput, buildError] = await Promise.all([
      build.exited,
      new Response(build.stdout).text(),
      new Response(build.stderr).text(),
    ])
    expect(buildCode, buildError || buildOutput).toBe(0)
    for (const args of [[], ["--helpers"]]) {
      const child = Bun.spawn(
        [
          ...(mode === "host" ? [process.execPath] : []),
          path.join(
            temp.path,
            mode === "host" ? "webfetch-lazy.js" : process.platform === "win32" ? "webfetch.exe" : "webfetch",
          ),
          "--bundled",
          ...args,
        ],
        {
          cwd: temp.path,
          env,
          stdout: "pipe",
          stderr: "pipe",
          signal: AbortSignal.timeout(15_000),
        },
      )
      const [code, stdout, stderr] = await Promise.all([
        child.exited,
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
      ])
      if (code !== 0) throw new Error(stderr || stdout)
      expect(stdout).toContain(args.length ? "WEBFETCH_SYNC_HELPERS_OK" : "WEBFETCH_LAZY_REGISTRATION_OK")
    }
  },
  120_000,
)
