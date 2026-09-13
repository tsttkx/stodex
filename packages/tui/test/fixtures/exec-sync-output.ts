import { execSyncWithDefaults_DEPRECATED } from '../../src-claude/utils/execFileNoThrowPortable'

const captured = execSyncWithDefaults_DEPRECATED('echo Stodex-output', { timeout: 5000 })
const discarded = execSyncWithDefaults_DEPRECATED('echo Stodex-output', {
  timeout: 5000,
  stdio: ['ignore', 'ignore', 'ignore'],
})
console.log(JSON.stringify({ captured, discarded }))
