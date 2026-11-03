import { expect, test } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

test("source startup does not import process runners, provider clients, HTTP helpers, editors, reports, or syntax languages", async () => {
  const child = Bun.spawn({
    cmd: [process.execPath, "--conditions=browser", "test/fixtures/startup-import.ts"],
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
  expect(stdout).toContain("STARTUP_IMPORT_OK")
}, 35_000)

test.each(["conversation", "native"])("cold %s Markdown only loads syntax highlighting for code blocks and preserves their colors", async (renderer) => {
  const child = Bun.spawn({
    cmd: [process.execPath, "--conditions=browser", "test/fixtures/markdown-highlight.tsx", ...(renderer === "native" ? ["--native"] : [])],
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

test.each([
  { title: "optional config writes, deep copies and usage statistics still use their original synchronous operations", fixture: "optional-data-operations.ts", marker: "OPTIONAL_DATA_OK" },
  { title: "specialized history rows render their original contents when first selected", fixture: "specialized-history.tsx", marker: "SPECIALIZED_HISTORY_OK" },
])("$title", async ({ fixture, marker }) => {
  const directory = await mkdtemp(join(tmpdir(), "stodex-optional-ui-"))
  try {
    const child = Bun.spawn([process.execPath, "--conditions=browser", `test/fixtures/${fixture}`], {
      cwd: join(import.meta.dir, ".."),
      env: { ...process.env, NODE_ENV: "production", STODEX_CONFIG_DIR: directory, CLAUDE_CONFIG_DIR: directory, HOME: directory, USERPROFILE: directory },
      stdout: "pipe", stderr: "pipe", signal: AbortSignal.timeout(30_000),
    })
    const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()])
    expect({ code, stdout, stderr }).toEqual({ code: 0, stdout: `${marker}\n`, stderr: "" })
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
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
