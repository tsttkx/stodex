import { isAbsolute, relative, resolve, sep } from 'node:path'

/**
 * Determine whether target, after resolution, is within base (including equal to base).
 * Relative targets are resolved against base (does not depend on process.cwd).
 * Uses platform path semantics for roots, volume boundaries and Windows casing.
 */
export function containsPath(base: string, target: string): boolean {
  const resolvedBase = resolve(base)
  const displacement = relative(resolvedBase, resolve(resolvedBase, target))
  return displacement !== '..' && !displacement.startsWith(`..${sep}`) && !isAbsolute(displacement)
}

/**
 * Validate whether the named workflow name is a legal identifier (reject path traversal).
 * Rejects: path separators, null bytes, `.` / `..`.
 * Returns the sanitized name, or null for illegal.
 */
export function sanitizeWorkflowName(name: string): string | null {
  if (typeof name !== 'string' || name.length === 0) return null
  if (name.includes('/') || name.includes('\\')) return null
  if (name.includes('\0')) return null
  if (name === '.' || name === '..') return null
  return name
}

/** A run ID is always one portable path segment, never a relative path. */
export const WORKFLOW_RUN_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/

export function requireWorkflowRunId(runId: string): string {
  if (WORKFLOW_RUN_ID_PATTERN.test(runId)) return runId
  throw new Error(`Invalid workflow run ID: ${runId}`)
}
