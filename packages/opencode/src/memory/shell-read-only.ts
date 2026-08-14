const COMMANDS = new Set([
  "ls",
  "find",
  "grep",
  "rg",
  "cat",
  "stat",
  "wc",
  "head",
  "tail",
  "pwd",
  "get-childitem",
  "get-content",
  "select-string",
  "measure-object",
  "get-item",
  "test-path",
])

const FIND_WRITES = new Set(["-delete", "-exec", "-execdir", "-ok", "-okdir", "-fprint", "-fprint0", "-fls", "-fprintf"])

type FlagArgType = "none" | "number" | "string"

// Copied from CCB's RIPGREP_READ_ONLY_COMMANDS. Flags omitted here, including
// --pre and --pre-glob, are intentionally denied because they can execute code.
const RIPGREP_FLAGS: Record<string, FlagArgType> = {
  "-e": "string",
  "--regexp": "string",
  "-f": "string",
  "-i": "none",
  "--ignore-case": "none",
  "-S": "none",
  "--smart-case": "none",
  "-F": "none",
  "--fixed-strings": "none",
  "-w": "none",
  "--word-regexp": "none",
  "-v": "none",
  "--invert-match": "none",
  "-c": "none",
  "--count": "none",
  "-l": "none",
  "--files-with-matches": "none",
  "--files-without-match": "none",
  "-n": "none",
  "--line-number": "none",
  "-o": "none",
  "--only-matching": "none",
  "-A": "number",
  "--after-context": "number",
  "-B": "number",
  "--before-context": "number",
  "-C": "number",
  "--context": "number",
  "-H": "none",
  "-h": "none",
  "--heading": "none",
  "--no-heading": "none",
  "-q": "none",
  "--quiet": "none",
  "--column": "none",
  "-g": "string",
  "--glob": "string",
  "-t": "string",
  "--type": "string",
  "-T": "string",
  "--type-not": "string",
  "--type-list": "none",
  "--hidden": "none",
  "--no-ignore": "none",
  "-u": "none",
  "-m": "number",
  "--max-count": "number",
  "-d": "number",
  "--max-depth": "number",
  "-a": "none",
  "--text": "none",
  "-z": "none",
  "-L": "none",
  "--follow": "none",
  "--color": "string",
  "--json": "none",
  "--stats": "none",
  "--help": "none",
  "--version": "none",
  "--debug": "none",
  "--": "none",
}

export type ParsedPart = {
  type: string
  text: string
}

export function check(command: string) {
  if (!command.trim()) return false
  if (/\|\||&&|[;`$(){}><\r\n]/.test(command)) return false
  return command.split("|").every((segment) => {
    const tokens = segment.trim().match(/(?:[^\s"']+|"[^"]*"|'[^']*')+/g) ?? []
    return validate(tokens.map((text) => ({ type: "word", text })))
  })
}

export function checkParsed(command: string, parsed: ParsedPart[][]) {
  if (!command.trim() || /\|\||&&|[;`$(){}><\r\n]/.test(command)) return false
  return parsed.length > 0 && parsed.every(validate)
}

function validate(parts: ParsedPart[]) {
  if (parts.some((part) => part.type === "concatenation")) return false
  const tokens = parts.map((part) => unquote(part.text))
  const name = tokens[0]?.toLowerCase()
  if (!name || !COMMANDS.has(name)) return false
  if (name === "find" && tokens.some((token) => FIND_WRITES.has(token.toLowerCase()))) return false
  if (name === "rg" && !validateRipgrep(tokens.slice(1))) return false
  return true
}

function unquote(text: string) {
  if (text.length < 2) return text
  const first = text[0]
  const last = text[text.length - 1]
  if ((first === '"' || first === "'") && first === last) return text.slice(1, -1)
  return text
}

// Copied from CCB's validateFlags argument-walking behavior for the rg subset.
function validateRipgrep(tokens: string[]) {
  for (let index = 0; index < tokens.length; index++) {
    const token = tokens[index]
    if (!token || token === "--") return true
    if (/^\\+-/.test(token)) return false
    if (!token.startsWith("-") || token === "-") continue

    const hasEquals = token.includes("=")
    const [flag, ...valueParts] = token.split("=")
    const inlineValue = valueParts.join("=")
    const type = flag ? RIPGREP_FLAGS[flag] : undefined

    if (!type) {
      const attached = flag?.match(/^(-[ABC])([0-9]+)$/)
      if (attached && RIPGREP_FLAGS[attached[1]!] === "number") continue
      if (flag?.startsWith("-") && !flag.startsWith("--") && flag.length > 2) {
        if ([...flag.slice(1)].every((name) => RIPGREP_FLAGS[`-${name}`] === "none")) continue
      }
      return false
    }
    if (type === "none") {
      if (hasEquals) return false
      continue
    }

    const value = hasEquals ? inlineValue : tokens[++index]
    if (value === undefined || value.startsWith("-")) return false
    if (type === "number" && !/^\d+$/.test(value)) return false
  }
  return true
}

export * as MemoryShellReadOnly from "./shell-read-only"
