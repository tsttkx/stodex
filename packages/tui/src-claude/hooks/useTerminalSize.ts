import { useTerminalSize as useInkTerminalSize } from '@anthropic/ink'
import type { TerminalSize } from '@anthropic/ink'

export function useTerminalSize(): TerminalSize {
  return useInkTerminalSize()
}
