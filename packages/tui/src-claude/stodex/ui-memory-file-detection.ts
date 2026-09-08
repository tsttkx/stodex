import { normalize } from 'path'

function comparable(value: string) {
  const normalized = normalize(value).replaceAll('\\', '/')
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized
}

export function isAutoManagedMemoryFile(filePath: string): boolean {
  const path = comparable(filePath)
  return (
    path.includes('/memory/') ||
    path.includes('/agent-memory/') ||
    path.includes('/agent-memory-local/') ||
    path.includes('/session-memory/') ||
    (path.includes('/projects/') && path.endsWith('.jsonl'))
  )
}

export function isMemoryDirectory(directory: string): boolean {
  const path = comparable(directory)
  return (
    path.endsWith('/memory') ||
    path.includes('/memory/') ||
    path.includes('/agent-memory') ||
    path.includes('/session-memory') ||
    path.includes('/projects/')
  )
}

export function isAutoManagedMemoryPattern(pattern: string): boolean {
  const value = pattern.replaceAll('\\', '/').toLowerCase()
  return (
    value.includes('memory') ||
    value.includes('session-memory') ||
    value.includes('agent-memory') ||
    value.includes('*.jsonl')
  )
}

export function isShellCommandTargetingMemory(command: string): boolean {
  const value = command.replaceAll('\\', '/').toLowerCase()
  return (
    value.includes('/memory/') ||
    value.includes('/agent-memory') ||
    value.includes('/session-memory') ||
    (value.includes('/projects/') && value.includes('.jsonl'))
  )
}
