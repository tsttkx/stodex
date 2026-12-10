// Only complete structured JSON is a data result. Scalars, logs, partial JSON,
// and prose containing JSON must retain their original text presentation.
export function formatJsonOutput(input: string) {
  if (!/^\s*[\[{]/.test(input)) return
  try {
    // Validate without reserializing decoded values: doing so rounds large
    // integers, loses duplicate keys, and changes escaped string bytes.
    JSON.parse(input)
  } catch {
    return
  }
  const tokens = input.match(/"(?:\\[\s\S]|[^"\\])*"|[{}\[\],:]|[^{}\[\],:\s]+/g)!
  let depth = 0
  // Untrusted tool results can nest thousands of levels. Keep every token,
  // but bound visual indentation so a small payload cannot expand quadratically.
  const indent = () => "  ".repeat(Math.min(depth, 32))
  const text = tokens.map((token, index) => {
    if (token === "{" || token === "[") {
      depth++
      return token + (tokens[index + 1] === (token === "{" ? "}" : "]") ? "" : "\n" + indent())
    }
    if (token === "}" || token === "]") {
      depth--
      return (tokens[index - 1] === (token === "}" ? "{" : "[") ? "" : "\n" + indent()) + token
    }
    if (token === ",") return ",\n" + indent()
    if (token === ":") return ": "
    return token
  }).join("")
  const fence = "`".repeat(Array.from(text.matchAll(/`+/g), match => match[0].length + 1)
    .reduce((length, value) => Math.max(length, value), 3))
  return { text, markdown: `${fence}json\n${text}\n${fence}` }
}
