import { expect, test } from "bun:test"
import path from "node:path"

test("actual Codex plugin reload and full instance disposal", async () => {
  const child = Bun.spawn(
    [process.execPath, "test", path.join(import.meta.dir, "../fixture/codex-provider-reload.ts"), "--timeout", "15000"],
    { cwd: path.join(import.meta.dir, "../.."), stdout: "pipe", stderr: "pipe" },
  )
  const watchdog = setTimeout(() => child.kill(), 45000)
  try {
    const [exitCode, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ])
    expect({ exitCode, stdout, stderr }).toMatchObject({ exitCode: 0 })
    expect(stderr).toContain("2 pass")
    process.stderr.write(stderr)
  } finally {
    clearTimeout(watchdog)
    if (child.exitCode === null) child.kill()
    await child.exited
  }
}, 50000)
