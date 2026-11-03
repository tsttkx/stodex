import { expect, test } from "bun:test"
import { join } from "node:path"

for (const mode of ["async", "sync", "node-which"]) {
  test(`lazy command boundary preserves real ${mode} execution`, async () => {
    const child = Bun.spawn({
      cmd: [process.execPath, "test/fixtures/exec-lazy-boundary.ts", mode],
      cwd: join(import.meta.dir, ".."),
      stdout: "pipe",
      stderr: "pipe",
      signal: AbortSignal.timeout(30_000),
    })
    const [code, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ])
    if (code !== 0) throw new Error(stderr || stdout)
    expect(stdout).toContain(`EXEC_LAZY_OK ${mode}`)
  }, 35_000)
}
