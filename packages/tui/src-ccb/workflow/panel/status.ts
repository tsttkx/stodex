import type { AgentProgress, RunProgress } from '../progress/store.js'
import type { Theme } from '@anthropic/ink'
import { formatNumber } from '../../../src-claude/utils/format.js'

/** run status -> dot character (used by top tab). */
export const STATUS_DOT: Record<RunProgress['status'], string> = {
  running: '●',
  paused: 'Ⅱ',
  permission: '!',
  completed: '✓',
  failed: '✗',
  killed: '■',
}

/** run status -> ink theme color token (follows existing WorkflowList palette). */
export const RUN_STATUS_COLOR: Record<RunProgress['status'], string> = {
  running: 'warning',
  paused: 'warning',
  permission: 'warning',
  completed: 'success',
  failed: 'error',
  killed: 'subtle',
}

/** run status -> display text (used by header; aligns with reference image done/running). */
export const RUN_STATUS_TEXT: Record<RunProgress['status'], string> = {
  running: 'running',
  paused: 'paused',
  permission: 'permission',
  completed: 'done',
  failed: 'failed',
  killed: 'killed',
}

/** merged phase status in the sidebar (includes pending: declared by meta but not started). */
export type PhaseStatus = 'running' | 'paused' | 'done' | 'pending' | 'killed'

export const PHASE_MARK: Record<PhaseStatus, string> = {
  killed: '■',
  running: '●',
  paused: 'Ⅱ',
  done: '✓',
  pending: '○',
}

export const PHASE_COLOR: Record<PhaseStatus, string> = {
  killed: 'subtle',
  running: 'warning',
  paused: 'warning',
  done: 'success',
  pending: 'subtle',
}

/** visual for an agent row: mark character + color (running has the mark overridden by a spinner animation in UI). */
export type AgentVisual = { mark: string; color: keyof Theme }

/**
 * agent status -> visual.
 * - running -> ● warning (UI overrides mark with spinner animation)
 * - done·dead -> ✗ error
 * - done·ok -> ✓ success
 */
export function agentVisual(a: AgentProgress): AgentVisual {
  if (a.status === 'running') return { mark: '●', color: 'warning' }
  if (a.status === 'paused') return { mark: 'Ⅱ', color: 'warning' }
  if (a.resultKind === 'dead') return { mark: '✗', color: 'error' }
  if (a.resultKind === 'unknown') return { mark: '○', color: 'subtle' }
  if (a.resultKind === 'stopped') return { mark: '■', color: 'subtle' }
  return { mark: '✓', color: 'success' }
}

/** Token counts use the shared compact k/m/b notation. */
export function formatTokenCount(n: number | undefined): string {
  return formatNumber(n ?? 0)
}

/**
 * right-side stats text for an agent row: `model · Nk tok · N tool`.
 * Omits the prefix when there is no model; token/tool refresh in real time via agent_progress while running.
 */
export function agentMetaText(a: AgentProgress): string {
  const parts: string[] = []
  if (a.model) parts.push(a.model)
  parts.push(`${a.tokenCount === undefined ? '—' : formatTokenCount(a.tokenCount)} tok`)
  parts.push(`${a.toolCount ?? '—'} tool`)
  return parts.join(' · ')
}
