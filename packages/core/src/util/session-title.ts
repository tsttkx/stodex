export function isDefaultSessionTitle(title?: string, manualTitle?: unknown) {
  if (typeof manualTitle === "string" && manualTitle === title) return false
  return !title?.trim() || /^(New session|Child session)( - \d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z)?$/.test(title)
}

export function taskTitle(text: string) {
  const characters = Array.from(text.trim().replace(/\s+/g, " "))
  return characters.length > 120 ? `${characters.slice(0, 117).join("")}...` : characters.join("")
}
