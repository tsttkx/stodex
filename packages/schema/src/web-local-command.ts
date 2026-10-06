/** Commands with server-owned local execution, separate from ordinary prompt admission. */
export const webLocalCommands = ["skills", "skill", "doctor", "goal", "btw", "reload-plugins", "cost"] as const

export function parseWebLocalCommand(text: string) {
  const match = /^\s*\/([^\s]+)(?:\s+([\s\S]*))?$/.exec(text)
  const name = match?.[1]?.toLowerCase()
  if (!webLocalCommands.some((command) => command === name)) return
  if ((name === "skills" || name === "skill") && match?.[2]?.trim()) return
  return { name: name!, arguments: match?.[2]?.trim() ?? "" }
}
