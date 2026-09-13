import { expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { basename, dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

test("native memory hooks and worktree setup retain their local behavior", async () => {
  // The child isolates bootstrap, hook registration, and settings caches.
  const directory = mkdtempSync(join(tmpdir(), "stodex-maintenance-"))
  try {
    const child = Bun.spawn(
      [
        process.execPath,
        "--eval",
        String.raw`import assert from 'node:assert/strict';
import { join, resolve, sep } from 'node:path';
const root = ${JSON.stringify(directory)};
const bootstrap = await import(${JSON.stringify(new URL("../src-claude/bootstrap/state.ts", import.meta.url).href)});
bootstrap.setOriginalCwd(root);
bootstrap.setCwdState(root);
bootstrap.setProjectRoot(root);
const git = async (...args) => {
  const child = Bun.spawn(['git', ...args], { cwd: root, stdout: 'pipe', stderr: 'pipe' });
  const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  assert.equal(code, 0, stderr);
  return stdout.trim();
};
await git('init', '--initial-branch=main');
await Bun.write(join(root, '.gitignore'), '.claude/\nlocal.env\nprivate.env\n');
await Bun.write(join(root, '.worktreeinclude'), 'local.env\npublic.txt\n');
await Bun.write(join(root, 'tracked.txt'), 'tracked evidence');
await git('add', '.gitignore', '.worktreeinclude', 'tracked.txt');
// This commit belongs solely to the disposable fixture repository.
await git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '-m', 'fixture');
await git('update-ref', 'refs/remotes/origin/main', 'HEAD');
await git('symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main');
await Bun.write(join(root, 'local.env'), 'included local setting');
await Bun.write(join(root, 'private.env'), 'excluded local setting');
await Bun.write(join(root, 'public.txt'), 'not ignored, do not copy');
await Bun.write(join(root, '.claude', 'settings.local.json'), '{"attribution":{"commit":"local commit","pr":"local pr"}}');

const hooks = await import(${JSON.stringify(new URL("../src-claude/utils/sessionFileAccessHooks.ts", import.meta.url).href)});
const paths = await import(${JSON.stringify(new URL("../src-claude/memdir/paths.ts", import.meta.url).href)});
const memoryPath = join(paths.getAutoMemPath(), 'local.md');
const memoryInputs = [
  ['Read', { file_path: join(process.env.CLAUDE_CONFIG_DIR, 'session-memory', 'session.md') }],
  ['Grep', { pattern: 'result', glob: '**/session-memory/*.md' }],
  ['Glob', { pattern: '**/session-memory/*.md' }],
  ['Edit', { file_path: memoryPath, old_string: 'old', new_string: 'new' }],
  ['Write', { file_path: memoryPath, content: 'memory' }],
];
for (const [name, input] of memoryInputs) assert.equal(hooks.isMemoryFileAccess(name, input), true, name);
assert.equal(hooks.isMemoryFileAccess('Read', { file_path: join(root, 'tracked.txt') }), false);
assert.equal(hooks.isMemoryFileAccess('Read', { file_path: 42 }), false);
assert.equal(hooks.isMemoryFileAccess('Write', { file_path: memoryPath }), false);
hooks.registerSessionFileAccessHooks();
const registered = bootstrap.getRegisteredHooks().PostToolUse;
assert.deepEqual(registered.map(entry => entry.matcher), ['Read', 'Grep', 'Glob', 'Edit', 'Write']);
for (const [name, input] of memoryInputs) {
  const hook = registered.find(entry => entry.matcher === name).hooks[0];
  assert.equal(hook.type, 'callback');
  assert.equal(hook.internal, true);
  assert.equal(hook.timeout, 1);
  assert.deepEqual(await hook.callback({
    session_id: 'fixture', transcript_path: join(root, 'transcript.jsonl'), cwd: root,
    hook_event_name: 'PostToolUse', tool_name: name, tool_input: input,
    tool_response: {}, tool_use_id: 'fixture-tool',
  }, 'fixture-tool', undefined), {});
}

const recall = await import(${JSON.stringify(new URL("../src-claude/memdir/findRelevantMemories.ts", import.meta.url).href)});
const scan = await import(${JSON.stringify(new URL("../src-claude/memdir/memoryScan.ts", import.meta.url).href)});
const memoryDir = join(root, 'memory-fixture');
await Bun.write(join(memoryDir, 'MEMORY.md'), 'Already present in system prompt');
await Bun.write(join(memoryDir, 'nested', 'MEMORY.md'), 'Nested entrypoint');
await Bun.write(join(memoryDir, 'nested', 'evidence.md'), '---\ndescription: Verified evidence\ntype: project\n---\nEvidence retained.');
await Bun.write(join(memoryDir, 'notes.txt'), 'Not a memory document');
const signal = new AbortController().signal;
const entries = await scan.scanMemoryFiles(memoryDir, signal);
assert.equal(entries.length, 1);
assert.equal(entries[0].description, 'Verified evidence');
assert.equal(entries[0].type, 'project');
assert.ok(entries[0].mtimeMs > 0);
assert.deepEqual(await recall.findRelevantMemories('evidence', memoryDir, signal, [], new Set(entries.map(entry => entry.filePath))), []);
assert.deepEqual(await recall.findRelevantMemories('evidence', join(root, 'missing-memory'), signal), []);

const attribution = await import(${JSON.stringify(new URL("../src-claude/utils/attribution.ts", import.meta.url).href)});
assert.deepEqual(attribution.getAttributionTexts(), { commit: 'local commit', pr: 'local pr' });
const worktree = await import(${JSON.stringify(new URL("../src-claude/utils/worktree.ts", import.meta.url).href)});
for (const slug of ['../escape', '/absolute', 'C:\\escape', 'a/../b', 'bad name']) assert.throws(() => worktree.validateWorktreeSlug(slug));
const created = await worktree.createAgentWorktree('fixture/review');
const expectedPath = join(root, '.claude', 'worktrees', 'fixture+review');
assert.equal(resolve(created.worktreePath), resolve(expectedPath));
assert.equal(created.worktreeBranch, 'worktree-fixture+review');
assert.equal(await Bun.file(join(created.worktreePath, 'tracked.txt')).text(), 'tracked evidence');
assert.equal(await Bun.file(join(created.worktreePath, 'local.env')).text(), 'included local setting');
assert.equal(await Bun.file(join(created.worktreePath, 'private.env')).exists(), false);
assert.equal(await Bun.file(join(created.worktreePath, 'public.txt')).exists(), false);
assert.deepEqual(await Bun.file(join(created.worktreePath, '.claude', 'settings.local.json')).json(), { attribution: { commit: 'local commit', pr: 'local pr' } });
assert.equal(resolve(await git('config', 'core.hooksPath')), resolve(join(root, '.git', 'hooks')));
await Bun.write(join(created.worktreePath, 'user-result.txt'), 'preserve on resume');
assert.deepEqual(await worktree.createAgentWorktree('fixture/review'), created);
assert.equal(await Bun.file(join(created.worktreePath, 'user-result.txt')).text(), 'preserve on resume');
// Verify the exact disposable target before invoking recursive worktree removal.
assert.ok(resolve(created.worktreePath).startsWith(resolve(root) + sep));
assert.equal(resolve(created.gitRoot), resolve(root));
assert.equal(await worktree.removeAgentWorktree(created.worktreePath, created.worktreeBranch, created.gitRoot), true);
assert.equal(await Bun.file(join(created.worktreePath, 'tracked.txt')).exists(), false);
assert.equal(await git('branch', '--list', created.worktreeBranch), '');
console.log('memory-hooks, memory-recall, attribution, worktree-create-resume-remove passed');
process.exit(0);`,
      ],
      {
        cwd: fileURLToPath(new URL("..", import.meta.url)),
        env: {
          ...process.env,
          USER_TYPE: "external",
          CLAUDE_CONFIG_DIR: join(directory, "config"),
          CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
          CLAUDE_CODE_DISABLE_AUTO_MEMORY: "0",
          CLAUDE_CODE_REMOTE_MEMORY_DIR: "",
          CLAUDE_CODE_USE_BEDROCK: "",
          CLAUDE_CODE_USE_VERTEX: "",
          CLAUDE_CODE_USE_FOUNDRY: "",
          GIT_CONFIG_GLOBAL: join(directory, "empty-gitconfig"),
          GIT_CONFIG_NOSYSTEM: "1",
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
    expect(stdout.trim()).toBe("memory-hooks, memory-recall, attribution, worktree-create-resume-remove passed")
  } finally {
    expect(dirname(directory)).toBe(tmpdir())
    expect(basename(directory).startsWith("stodex-maintenance-")).toBe(true)
    rmSync(directory, { recursive: true, force: true })
  }
}, 60000)
