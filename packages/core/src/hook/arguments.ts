import { parse } from "shell-quote"

/** Parse hook arguments with Claude Code's shell-quote behavior. */
export function parseArguments(args: string): string[] {
  if (!args || !args.trim()) return []

  try {
    return parse(args, (key) => `$${key}`).filter((token): token is string => typeof token === "string")
  } catch {
    return args.split(/\s+/).filter(Boolean)
  }
}

/**
 * Substitute the argument placeholders supported by Claude Code prompt hooks.
 * The raw hook input is appended when the prompt has no placeholder.
 */
export function substituteArguments(content: string, args: string | undefined, appendIfNoPlaceholder = true): string {
  if (args === undefined || args === null) return content

  const placeholders = /\$ARGUMENTS(?:\[(\d+)\])?|\$(\d+)(?!\w)/g
  if (content.search(placeholders) === -1)
    return appendIfNoPlaceholder && args ? `${content}\n\nARGUMENTS: ${args}` : content
  const parsedArgs = parseArguments(args)
  return content.replace(placeholders, (_, indexed: string | undefined, shorthand: string | undefined) => {
    const index = indexed ?? shorthand
    return index === undefined ? args : (parsedArgs[Number(index)] ?? "")
  })
}
