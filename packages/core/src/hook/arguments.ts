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

  const parsedArgs = parseArguments(args)
  const originalContent = content
  const indexed = content.replace(/\$ARGUMENTS\[(\d+)\]/g, (_, index: string) => parsedArgs[Number.parseInt(index, 10)] ?? "")
  const shorthand = indexed.replace(/\$(\d+)(?!\w)/g, (_, index: string) => parsedArgs[Number.parseInt(index, 10)] ?? "")
  const substituted = shorthand.replaceAll("$ARGUMENTS", args)
  if (substituted === originalContent && appendIfNoPlaceholder && args) return substituted + `\n\nARGUMENTS: ${args}`
  return substituted
}
