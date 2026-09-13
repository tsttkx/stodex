import { expect, test } from 'bun:test'
import { execSyncWithDefaults_DEPRECATED } from '../src-claude/utils/execFileNoThrowPortable'

test('sync command output is trimmed when captured and absent when discarded', () => {
  expect(execSyncWithDefaults_DEPRECATED('echo Stodex-output', { timeout: 5000 })).toBe('Stodex-output')
  expect(execSyncWithDefaults_DEPRECATED('echo Stodex-output', {
    timeout: 5000,
    stdio: ['ignore', 'ignore', 'ignore'],
  })).toBeNull()
})

test('both sync command signatures reject an already aborted signal before execution', () => {
  const controller = new AbortController()
  const reason = new Error('Cancelled before launch')
  controller.abort(reason)
  expect(() => execSyncWithDefaults_DEPRECATED('echo Stodex-output', controller.signal)).toThrow(reason)
  expect(() => execSyncWithDefaults_DEPRECATED('echo Stodex-output', { abortSignal: controller.signal })).toThrow(reason)
})
