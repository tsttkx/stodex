import { expect, test } from "bun:test"
import path from "node:path"
import { pathToFileURL } from "node:url"
import { tmpdir } from "../fixture/fixture"
import { isolatedEnv } from "../lib/cli-process"

test("a fresh CLI resolves a resumed Web conversation's shared owner before attaching", async () => {
  await using temp = await tmpdir()
  const module = pathToFileURL(path.resolve(import.meta.dir, "../../src/cli/tui/session-host.ts")).href
  const child = Bun.spawn([process.execPath, "--conditions=browser", "-e", [
    'const { TuiSessionHost } = await import(' + JSON.stringify(module) + ');',
    'const terminal = await TuiSessionHost.prepare({ directory: process.env.STODEX_TEST_HOME });',
    'try {',
    'const response = await fetch(terminal.url + "/session", { method: "POST",',
    'headers: { ...terminal.headers, "Content-Type": "application/json" },',
    'body: JSON.stringify({ metadata: { webSession: true, interactive: true } }) });',
    'if (!response.ok) throw new Error(await response.text());',
    'const session = await response.json();',
    'if (session.metadata.webHostSessionID !== terminal.sessionID) throw new Error("Missing shared owner");',
    'const target = await terminal.host.connect(session.id, process.env.STODEX_TEST_HOME);',
    'if (target.url !== terminal.url) throw new Error("Resume spawned an incorrect per-conversation host");',
    'await terminal.host.release(session.id);',
    'const again = await terminal.host.connect(session.id, process.env.STODEX_TEST_HOME);',
    'if (again.url !== terminal.url) throw new Error("Reattachment lost the shared owner");',
    'console.log("TUI_SHARED_RESUME_OK");',
    '} finally { await terminal.stop(); }',
  ].join("\n")], {
    cwd: path.resolve(import.meta.dir, "../.."),
    env: { ...process.env, ...isolatedEnv(temp.path, "{}"), STODEX_AGENT_HOST_STATE: temp.path },
    stdout: "pipe", stderr: "pipe", signal: AbortSignal.timeout(60_000),
  })
  const [code, stdout, stderr] = await Promise.all([
    child.exited, new Response(child.stdout).text(), new Response(child.stderr).text(),
  ])
  expect({ code, stderr }).toEqual({ code: 0, stderr: "" })
  expect(stdout).toContain("TUI_SHARED_RESUME_OK")
}, 70_000)
