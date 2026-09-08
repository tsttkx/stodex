import { mkdir, writeFile } from "node:fs/promises"
import path from "node:path"
import { DEFAULT_BINDINGS } from "./claude/defaultBindings"
import { editFileInEditor } from "./memory/external"

const NON_REBINDABLE = new Set(["ctrl+c", "ctrl+d", "ctrl+m"])

/** Claude's /keybindings command: create the documented template, then open it. */
export async function openClaudeKeybindings(configDirectory: string) {
  const keybindingsPath = path.join(configDirectory, "keybindings.json")
  let fileExists = false
  await mkdir(path.dirname(keybindingsPath), { recursive: true })
  try {
    await writeFile(keybindingsPath, generateKeybindingsTemplate(), { encoding: "utf8", flag: "wx" })
  } catch (error) {
    if (errorCode(error) !== "EEXIST") throw error
    fileExists = true
  }
  const result = editFileInEditor(keybindingsPath)
  if (result.error) {
    return `${fileExists ? "Opened" : "Created"} ${keybindingsPath}. Could not open in editor: ${result.error}`
  }
  return fileExists
    ? `Opened ${keybindingsPath} in your editor.`
    : `Created ${keybindingsPath} with template. Opened in your editor.`
}

export function generateKeybindingsTemplate() {
  const bindings = DEFAULT_BINDINGS
    .map((block) => ({
      context: block.context,
      bindings: Object.fromEntries(
        Object.entries(block.bindings).filter(([key]) => !NON_REBINDABLE.has(key.toLowerCase())),
      ),
    }))
    .filter((block) => Object.keys(block.bindings).length > 0)
  return `${JSON.stringify({
    $schema: "https://www.schemastore.org/claude-code-keybindings.json",
    $docs: "https://code.claude.com/docs/en/keybindings",
    bindings,
  }, null, 2)}\n`
}

function errorCode(error: unknown) {
  return typeof error === "object" && error !== null && "code" in error && typeof error.code === "string"
    ? error.code
    : undefined
}
