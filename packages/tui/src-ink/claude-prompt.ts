import type { StodexCommand, StodexCommandHandler } from "./command"
import {
  expandPastedTextRefs,
  formatPastedTextRef,
  getPastedTextRefNumLines,
} from "./ccb/pasted-text"
import type { PastedTextContent } from "./ccb/pasted-text"

export type PastedText = PastedTextContent
export { expandPastedTextRefs, formatPastedTextRef, getPastedTextRefNumLines }

export function resolvePromptSubmission(
  input: string,
  pasted: Record<number, PastedText>,
  commands: readonly StodexCommand[],
  handlers: readonly StodexCommandHandler[],
) {
  const expanded = expandPastedTextRefs(input, pasted)
  const trimmed = expanded.trim()
  if (!trimmed) return { type: "empty" as const }
  if (["exit", "quit", ":q", ":q!", ":wq", ":wq!"].includes(trimmed)) {
    return { type: "exit" as const }
  }
  if (trimmed.startsWith("/")) {
    const [name, ...args] = trimmed.slice(1).split(/\s+/)
    const command = commands.find((candidate) =>
      (candidate.userFacingName?.() ?? candidate.name) === name || candidate.aliases?.includes(name),
    )
    const handler = command
      ? handlers.find((candidate) => candidate.name === command.name && candidate.run)
      : undefined
    if (command && handler?.run) {
      return { type: "command" as const, command, run: handler.run, arguments: args.join(" ") }
    }
  }
  return { type: "prompt" as const, text: expanded }
}
