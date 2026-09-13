import { expect, test } from 'bun:test'
import { fileURLToPath } from 'node:url'
import { execSyncWithDefaults_DEPRECATED } from '../src-claude/utils/execFileNoThrowPortable'

test('sync command output is trimmed when captured and absent when discarded', async () => {
  // Long-running render tests can make Bun's Windows spawnSync report a 5s
  // timeout in under 100ms. Keep the real shell check in its own process.
  const child = Bun.spawn([process.execPath, fileURLToPath(new URL('./fixtures/exec-sync-output.ts', import.meta.url))], {
    cwd: import.meta.dir,
    stdin: 'ignore',
    stdout: 'pipe',
    stderr: 'pipe',
  })
  const [exitCode, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ])
  expect({ exitCode, stderr }).toEqual({ exitCode: 0, stderr: '' })
  expect(JSON.parse(stdout)).toEqual({ captured: 'Stodex-output', discarded: null })
})

test('both sync command signatures reject an already aborted signal before execution', () => {
  const controller = new AbortController()
  const reason = new Error('Cancelled before launch')
  controller.abort(reason)
  expect(() => execSyncWithDefaults_DEPRECATED('echo Stodex-output', controller.signal)).toThrow(reason)
  expect(() => execSyncWithDefaults_DEPRECATED('echo Stodex-output', { abortSignal: controller.signal })).toThrow(reason)
})
