import { expect, test } from "bun:test"
import path from "node:path"

test("Codex device cancellation and resolved browser lifetime", async () => {
  const child = Bun.spawn(
    [
      process.execPath,
      "test",
      path.join(import.meta.dir, "../fixture/codex-device-cancel.ts"),
      path.join(import.meta.dir, "../fixture/codex-browser-resolved-dispose.ts"),
      "--timeout",
      "30000",
    ],
    {
      cwd: path.join(import.meta.dir, "../.."),
      stdout: "pipe",
      stderr: "pipe",
    },
  )
  const watchdog = setTimeout(() => child.kill(), 150_000)
  try {
    const [exitCode, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ])
    expect({ exitCode, stdout, stderr }).toMatchObject({ exitCode: 0 })
    expect(stderr).toContain("0 fail")
    process.stderr.write(stderr)
  } finally {
    clearTimeout(watchdog)
    if (child.exitCode === null) child.kill()
    await child.exited
  }
}, 155_000)
