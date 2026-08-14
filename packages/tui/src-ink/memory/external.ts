import { spawn, spawnSync } from "node:child_process"
import { accessSync, readFileSync } from "node:fs"
import path from "node:path"
import { instances } from "@anthropic/ink"

const GUI_EDITORS = ["code", "cursor", "windsurf", "codium", "subl", "atom", "gedit", "notepad++", "notepad"]
const EDITOR_OVERRIDES: Record<string, string> = {
  code: "code -w",
  subl: "subl --wait",
}

let resolvedEditor: string | undefined
let didResolveEditor = false

export function editFileInEditor(filePath: string) {
  const ink = instances.get(process.stdout)
  if (!ink) throw new Error("Ink instance not found - cannot pause rendering")
  const editor = getExternalEditor()
  if (!editor) return { content: null }
  accessSync(filePath)
  const useAlternateScreen = classifyGuiEditor(editor) === undefined
  if (useAlternateScreen) ink.enterAlternateScreen()
  if (!useAlternateScreen) {
    ink.pause()
    ink.suspendStdin()
  }
  try {
    const editorCommand = EDITOR_OVERRIDES[editor] ?? editor
    const result = process.platform === "win32"
      ? spawnSync(`${editorCommand} "${filePath}"`, { stdio: "inherit", shell: true })
      : spawnSync(editorCommand.split(" ")[0]!, [...editorCommand.split(" ").slice(1), filePath], { stdio: "inherit" })
    if (result.error) return { content: null, error: result.error.message }
    if (result.status !== null && result.status !== 0) return { content: null, error: `${editor} exited with code ${result.status}` }
    return { content: readFileSync(filePath, "utf8") }
  } finally {
    if (useAlternateScreen) ink.exitAlternateScreen()
    if (!useAlternateScreen) {
      ink.resumeStdin()
      ink.resume()
    }
  }
}

export async function openPath(target: string) {
  return new Promise<boolean>((resolve) => {
    const command = process.platform === "win32" ? "explorer" : process.platform === "darwin" ? "open" : "xdg-open"
    const child = spawn(command, [target], { detached: true, stdio: "ignore" })
    child.once("error", () => resolve(false))
    child.once("spawn", () => {
      child.unref()
      resolve(true)
    })
  })
}

export function classifyGuiEditor(editor: string) {
  const base = path.basename(editor.split(" ")[0] ?? "")
  return GUI_EDITORS.find((candidate) => base.includes(candidate))
}

export function getExternalEditor() {
  if (didResolveEditor) return resolvedEditor
  didResolveEditor = true
  if (process.env.VISUAL?.trim()) resolvedEditor = process.env.VISUAL.trim()
  if (!resolvedEditor && process.env.EDITOR?.trim()) resolvedEditor = process.env.EDITOR.trim()
  if (!resolvedEditor && process.platform === "win32") resolvedEditor = "start /wait notepad"
  if (!resolvedEditor) resolvedEditor = ["code", "vi", "nano"].find((command) => Bun.which(command))
  return resolvedEditor
}
