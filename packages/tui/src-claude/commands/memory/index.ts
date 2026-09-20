import type { Command } from '../../types/command.js'

const memory: Command = {
  type: 'local-jsx',
  name: 'memory',
  description: 'Edit Stodex memory files',
  load: () => import('./memory.js'),
}

export default memory
