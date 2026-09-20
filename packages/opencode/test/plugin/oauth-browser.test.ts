import { expect, test } from "bun:test"
import path from "node:path"

test("browser-opening OAuth plugins validate callbacks and preserve the latest login", async () => {
  const child = Bun.spawn([process.execPath, path.join(import.meta.dir, "../fixture/oauth-browser.ts")], {
    stdout: "pipe",
    stderr: "pipe",
  })
  const timeout = setTimeout(() => child.kill(), 15000)
  const [exitCode, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]).finally(() => clearTimeout(timeout))
  expect({ exitCode, stderr }).toEqual({ exitCode: 0, stderr: "" })
  expect(stdout).toContain("DigitalOcean callback scenarios passed")
  expect(stdout).toContain("Snowflake callback scenarios passed")
})
