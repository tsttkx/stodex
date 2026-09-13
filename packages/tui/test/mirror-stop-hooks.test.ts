import { expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { basename, dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

test("mirror stop callbacks receive only assistant text and retain empty-message behavior", async () => {
  const directory = mkdtempSync(join(tmpdir(), "stodex-stop-hooks-"))
  try {
    const child = Bun.spawn(
      [
        process.execPath,
        "--eval",
        `import assert from 'node:assert/strict';
const bootstrap = await import(${JSON.stringify(new URL("../src-ccb/bootstrap/state.ts", import.meta.url).href)});
bootstrap.setOriginalCwd(${JSON.stringify(directory)});
bootstrap.setCwdState(${JSON.stringify(directory)});
bootstrap.setProjectRoot(${JSON.stringify(directory)});
const hooks = await import(${JSON.stringify(new URL("../src-ccb/utils/hooks.ts", import.meta.url).href)});
const seen = [];
const callback = { type: 'callback', internal: true, callback: async input => { seen.push(input); return {}; } };
bootstrap.registerHookCallbacks({ Stop: [{ hooks: [callback] }], StopFailure: [{ hooks: [callback] }] });
const assistant = {
  type: 'assistant', uuid: '00000000-0000-0000-0000-000000000001',
  message: { content: [
    { type: 'text', text: '  First result' },
    { type: 'thinking', thinking: 'Private reasoning', signature: '' },
    { type: 'text', text: 'Second result  ' },
  ] },
};
await hooks.executeStopFailureHooks(assistant, undefined, 1000);
for await (const result of hooks.executeStopHooks(undefined, undefined, 1000, false, undefined, undefined, [assistant])) {}
for await (const result of hooks.executeStopHooks(undefined, undefined, 1000, false, undefined, undefined, [])) {}
assert.deepEqual(seen.map(input => ({ event: input.hook_event_name, text: input.last_assistant_message })), [
  { event: 'StopFailure', text: 'First result\\nSecond result' },
  { event: 'Stop', text: 'First result\\nSecond result' },
  { event: 'Stop', text: undefined },
]);
console.log('stop callback text verified');
process.exit(0);`,
      ],
      {
        cwd: fileURLToPath(new URL("..", import.meta.url)),
        env: {
          ...process.env,
          CLAUDE_CONFIG_DIR: join(directory, "config"),
          CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
        },
        stdout: "pipe",
        stderr: "pipe",
      },
    )
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ])
    expect({ exitCode, stderr }).toEqual({ exitCode: 0, stderr: "" })
    expect(stdout.trim()).toBe("stop callback text verified")
  } finally {
    expect(dirname(directory)).toBe(tmpdir())
    expect(basename(directory).startsWith("stodex-stop-hooks-")).toBe(true)
    rmSync(directory, { recursive: true, force: true })
  }
}, 30000)
