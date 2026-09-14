import { expect, test } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

test("cold Markdown only loads syntax highlighting for code blocks and preserves their colors", async () => {
  const child = Bun.spawn({
    cmd: [process.execPath, "--conditions=browser", "test/fixtures/markdown-highlight.tsx"],
    cwd: join(import.meta.dir, ".."),
    env: { ...process.env, FORCE_COLOR: "3", NO_COLOR: undefined },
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
  expect(stdout).toContain("MARKDOWN_HIGHLIGHT_OK")
}, 35_000)

test("the first completed reply stays responsive in a cold TUI process", async () => {
  const directory = await mkdtemp(join(tmpdir(), "stodex-first-reply-"))
  try {
    const child = Bun.spawn({
      cmd: [process.execPath, "test", "--conditions=browser", "test/app-render.test.tsx", "-t", "a new session accepts input after its first plain reply"],
      cwd: join(import.meta.dir, ".."),
      env: {
        ...process.env,
        STODEX_CONFIG_DIR: directory,
        CLAUDE_CONFIG_DIR: directory,
        CLAUDE_CODE_NO_FLICKER: "1",
        STODEX_TEST_COLD_REPLY: "1",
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
    expect(stdout).toContain("FIRST_REPLY_OK")
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}, 35_000)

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
