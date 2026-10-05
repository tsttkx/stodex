import { expect, test } from "bun:test"
import path from "node:path"

test("debug v2 reports the resolved default model ID", async () => {
  const child = Bun.spawn([process.execPath, path.join(import.meta.dir, "../fixtures/debug-v2-boundary.ts")], {
    stdout: "pipe",
    stderr: "pipe",
  })
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ])
  expect(code, stderr).toBe(0)
  expect(JSON.parse(stdout)).toEqual({ providers: [], default: "test-model", small: {} })
})
