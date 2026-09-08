const BASH_SEARCH_COMMANDS = new Set([
  'find',
  'grep',
  'rg',
  'ag',
  'ack',
  'locate',
  'which',
  'whereis',
])

const BASH_READ_COMMANDS = new Set([
  'cat',
  'head',
  'tail',
  'less',
  'more',
  'wc',
  'stat',
  'file',
  'strings',
  'jq',
  'awk',
  'cut',
  'sort',
  'uniq',
  'tr',
])

const BASH_LIST_COMMANDS = new Set(['ls', 'tree', 'du'])
const BASH_SEMANTIC_NEUTRAL_COMMANDS = new Set([
  'echo',
  'printf',
  'true',
  'false',
  ':',
])

/** Copied from Claude Code's BashTool.isSearchOrReadBashCommand. */
export function isSearchOrReadBashCommand(command: string): {
  isSearch: boolean
  isRead: boolean
  isList: boolean
} {
  const { splitCommandWithOperators } = require('../utils/bash/commands.js') as {
    splitCommandWithOperators: (command: string) => string[]
  }
  let partsWithOperators: string[]
  try {
    partsWithOperators = splitCommandWithOperators(command)
  } catch {
    return { isSearch: false, isRead: false, isList: false }
  }
  if (partsWithOperators.length === 0) {
    return { isSearch: false, isRead: false, isList: false }
  }
  let hasSearch = false
  let hasRead = false
  let hasList = false
  let hasNonNeutralCommand = false
  let skipNextAsRedirectTarget = false
  for (const part of partsWithOperators) {
    if (skipNextAsRedirectTarget) {
      skipNextAsRedirectTarget = false
      continue
    }
    if (part === '>' || part === '>>' || part === '>&') {
      skipNextAsRedirectTarget = true
      continue
    }
    if (part === '||' || part === '&&' || part === '|' || part === ';') continue
    const baseCommand = part.trim().split(/\s+/)[0]
    if (!baseCommand) continue
    if (BASH_SEMANTIC_NEUTRAL_COMMANDS.has(baseCommand)) continue
    hasNonNeutralCommand = true
    const isPartSearch = BASH_SEARCH_COMMANDS.has(baseCommand)
    const isPartRead = BASH_READ_COMMANDS.has(baseCommand)
    const isPartList = BASH_LIST_COMMANDS.has(baseCommand)
    if (!isPartSearch && !isPartRead && !isPartList) {
      return { isSearch: false, isRead: false, isList: false }
    }
    if (isPartSearch) hasSearch = true
    if (isPartRead) hasRead = true
    if (isPartList) hasList = true
  }
  if (!hasNonNeutralCommand) {
    return { isSearch: false, isRead: false, isList: false }
  }
  return { isSearch: hasSearch, isRead: hasRead, isList: hasList }
}

const PS_SEARCH_COMMANDS = new Set([
  'select-string',
  'get-childitem',
  'findstr',
  'where.exe',
])

const PS_READ_COMMANDS = new Set([
  'get-content',
  'get-item',
  'test-path',
  'resolve-path',
  'get-process',
  'get-service',
  'get-childitem',
  'get-location',
  'get-filehash',
  'get-acl',
  'format-hex',
])

const PS_SEMANTIC_NEUTRAL_COMMANDS = new Set(['write-output', 'write-host'])
const WINDOWS_PATHEXT = /\.(exe|cmd|bat|com)$/

/** Copied from Claude Code's PowerShellTool search/read classifier. */
export function isSearchOrReadPowerShellCommand(command: string): {
  isSearch: boolean
  isRead: boolean
} {
  const trimmed = command.trim()
  if (!trimmed) return { isSearch: false, isRead: false }
  const parts = trimmed.split(/\s*[;|]\s*/).filter(Boolean)
  if (parts.length === 0) return { isSearch: false, isRead: false }
  let hasSearch = false
  let hasRead = false
  let hasNonNeutralCommand = false
  for (const part of parts) {
    const baseCommand = part.trim().split(/\s+/)[0]
    if (!baseCommand) continue
    const canonical = resolveToCanonical(baseCommand)
    if (PS_SEMANTIC_NEUTRAL_COMMANDS.has(canonical)) continue
    hasNonNeutralCommand = true
    const isPartSearch = PS_SEARCH_COMMANDS.has(canonical)
    const isPartRead = PS_READ_COMMANDS.has(canonical)
    if (!isPartSearch && !isPartRead) {
      return { isSearch: false, isRead: false }
    }
    if (isPartSearch) hasSearch = true
    if (isPartRead) hasRead = true
  }
  if (!hasNonNeutralCommand) return { isSearch: false, isRead: false }
  return { isSearch: hasSearch, isRead: hasRead }
}

function resolveToCanonical(name: string): string {
  const { COMMON_ALIASES } = require('../utils/powershell/parser.js') as {
    COMMON_ALIASES: Record<string, string>
  }
  const lower = !name.includes('\\') && !name.includes('/')
    ? name.toLowerCase().replace(WINDOWS_PATHEXT, '')
    : name.toLowerCase()
  return (COMMON_ALIASES[lower] ?? lower).toLowerCase()
}
