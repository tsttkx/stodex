import { expect, test } from "bun:test"
import path from "node:path"

for (const scenario of ["success", "clean-exit", "signal-exit", "error", "failure-exit", "cancel"]) {
  test(`MCP browser launch releases owned listeners after ${scenario}`, async () => {
    const child = Bun.spawn(
      [process.execPath, path.join(import.meta.dir, "../fixtures/mcp-browser-lifecycle.ts"), scenario],
      {
        stdout: "pipe",
        stderr: "pipe",
      },
    )
    const timeout = setTimeout(() => child.kill(), 15000)
    const [code, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]).finally(() => clearTimeout(timeout))
    expect({ code, stderr }).toEqual({ code: 0, stderr: "" })
    expect(JSON.parse(stdout)).toEqual({
      success: ["success", "clean-exit", "signal-exit"].includes(scenario),
      errorListeners: 1,
      exitListeners: 1,
      preservedError: true,
      preservedExit: true,
    })
  })
}
