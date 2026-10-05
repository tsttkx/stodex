import { expect, test } from "bun:test"
import path from "node:path"

test("OAuth browser pages follow actual token exchange outcomes", async () => {
  const child = Bun.spawn(
    [process.execPath, "test", path.join(import.meta.dir, "../fixture/oauth-callback-page.ts"), "--timeout", "30000"],
    {
      cwd: path.join(import.meta.dir, "../.."),
      stdout: "pipe",
      stderr: "pipe",
    },
  )
  const timeout = setTimeout(() => child.kill(), 150_000)
  const [exitCode, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]).finally(() => clearTimeout(timeout))
  expect({ exitCode, stdout, stderr }).toMatchObject({ exitCode: 0 })
  expect(stderr).toContain("0 fail")
  process.stderr.write(stderr)
}, 155_000)
