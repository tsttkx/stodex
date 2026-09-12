import { expect, test } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

test("first render, typing, and MCP, Help, and Workflow panels do not load the copied execution engine", async () => {
  const directory = await mkdtemp(join(tmpdir(), "stodex-startup-"))
  try {
    const child = Bun.spawn({
      cmd: [process.execPath, "--conditions=browser", "test/fixtures/startup-render.tsx"],
      cwd: join(import.meta.dir, ".."),
      env: {
        ...process.env,
        STODEX_CONFIG_DIR: directory,
        CLAUDE_CONFIG_DIR: directory,
        CLAUDE_CODE_NO_FLICKER: "1",
      },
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
    expect(stdout).toContain("STARTUP_BOUNDARY_OK")
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}, 35_000)
