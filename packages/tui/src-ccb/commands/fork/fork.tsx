import { feature } from 'bun:bundle'
import type { ReactNode } from 'react'
import type { LocalJSXCommandOnDone, LocalJSXCommandContext } from '../../types/command.js'

export async function call(
  onDone: LocalJSXCommandOnDone,
  _context: LocalJSXCommandContext,
  _args: string,
): Promise<ReactNode> {
  if (!feature('FORK_SUBAGENT')) {
    onDone('Fork subagent feature is not enabled. Set FEATURE_FORK_SUBAGENT=1 to enable.', { display: 'system' })
    return null
  }

  // This copied command has no Stodex session-execution callback attached.
  onDone('Fork is unavailable in this command entrypoint; no subagent was started.', { display: 'system' })
  return null
}
