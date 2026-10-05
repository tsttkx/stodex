const KEY_REGEX = /^[A-Za-z0-9._-]+$/
const WINDOWS_RESERVED_BASENAME = /^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/i
const MAX_KEY_LENGTH = 128

export function validateKey(key: string) {
  if (!key) throw new Error("Empty key")
  if (key.length > MAX_KEY_LENGTH) throw new Error(`Key too long (max ${MAX_KEY_LENGTH})`)
  if (!KEY_REGEX.test(key)) throw new Error(`Invalid key chars: ${JSON.stringify(key)}`)
  if (key.startsWith(".")) throw new Error("Leading dot forbidden")
  const basenameComponent = key.includes(".") ? key.split(".")[0]! : key
  if (WINDOWS_RESERVED_BASENAME.test(basenameComponent)) throw new Error(`Windows reserved name: ${key}`)
}

export function isValidKey(key: string) {
  try {
    validateKey(key)
    return true
  } catch {
    return false
  }
}

export function sessionName(sessionID: string) {
  if (!sessionID || sessionID === "." || sessionID === ".." || /[/\\:\0]/.test(sessionID)) {
    throw new Error(`Invalid session ID for memory path: ${JSON.stringify(sessionID)}`)
  }
  return sessionID
}

export * as MemoryValidate from "./validate"
