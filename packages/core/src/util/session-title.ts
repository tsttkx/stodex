export function isDefaultSessionTitle(title?: string, manualTitle?: unknown) {
  if (typeof manualTitle === "string" && manualTitle === title) return false
  const text = title?.trim()
  return !text || isSessionGreeting(text) || /^(New session|Child session)( - \d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z)?$/.test(text) || /^(?:Start a friendly conversation|Start a new conversation|Start coding session|Awaiting coding task|Respond to greeting|Greeting|Quick check-in|Light chat|Intro message|\/exit)$/i.test(text)
}

function isSessionGreeting(text: string) {
  return /^(?:h(?:i+|e+l+o*|ey+)|你好|您好)[!！.。？?，,\s]*$/i.test(text)
}

export function isSessionTitlePrompt(text: string) {
  const trimmed = text.trim()
  return trimmed.length > 0 && !trimmed.startsWith("/") && !/^[a-z]$/i.test(trimmed) && !isSessionGreeting(trimmed) && !["<local-command-stdout>", "<command-message>", "<command-name>", "<bash-input>"].some((prefix) => trimmed.startsWith(prefix))
}

export function taskTitle(text: string) {
  if (!isSessionTitlePrompt(text)) return ""
  const characters = Array.from(text.trim().replace(/\s+/g, " "))
  return characters.length > 120 ? `${characters.slice(0, 117).join("")}...` : characters.join("")
}
