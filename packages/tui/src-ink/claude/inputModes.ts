export type PromptInputMode = "prompt" | "bash"

export function prependModeCharacterToInput(input: string, mode: PromptInputMode) {
  return mode === "bash" ? `!${input}` : input
}

export function getModeFromInput(input: string): PromptInputMode {
  return input.startsWith("!") ? "bash" : "prompt"
}

export function getValueFromInput(input: string) {
  return getModeFromInput(input) === "bash" ? input.slice(1) : input
}

export function isInputModeCharacter(input: string) {
  return input === "!"
}
