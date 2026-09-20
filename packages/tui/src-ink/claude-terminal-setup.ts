import { randomBytes } from "node:crypto"
import { copyFile, mkdir, readFile, writeFile } from "node:fs/promises"
import { homedir } from "node:os"
import { dirname, join } from "node:path"
import { detectTerminal } from "./claude-ide"
import type { ParseError } from "jsonc-parser"

type TerminalSetupOptions = {
  terminal?: string | null
  home?: string
  platform?: NodeJS.Platform
  xdgConfigHome?: string
  appData?: string
  askpassMain?: string
  path?: string
}

const nativeCSIuTerminals: Record<string, string> = {
  ghostty: "Ghostty",
  kitty: "Kitty",
  "iTerm.app": "iTerm2",
  WezTerm: "WezTerm",
  WarpTerminal: "Warp",
}

export async function setupClaudeTerminal(options: TerminalSetupOptions = {}) {
  const terminal = options.terminal === undefined ? detectTerminal() : options.terminal
  const native = terminal ? nativeCSIuTerminals[terminal] : undefined
  if (native) {
    return {
      markConfigured: false,
      message: `Shift+Enter is natively supported in ${native}.\n\nNo configuration needed. Just use Shift+Enter to add newlines.`,
    }
  }
  if (!terminal || !["vscode", "cursor", "windsurf", "alacritty", "zed"].includes(terminal)) {
    const platformTerminal = (options.platform ?? process.platform) === "win32"
      ? "   • Windows: Windows Terminal\n"
      : ""
    return {
      markConfigured: false,
      message: `Terminal setup cannot be run from ${terminal || "your current terminal"}.\n\nThis command configures a convenient Shift+Enter shortcut for multi-line prompts.\nNote: You can already use backslash (\\) + return to add newlines.\n\nTo set up the shortcut (optional):\n1. Exit tmux/screen temporarily\n2. Run /terminal-setup directly in one of these terminals:\n${platformTerminal}   • IDE: VSCode, Cursor, Windsurf, Zed\n   • Other: Alacritty\n3. Return to tmux/screen - settings will persist\n\nNote: iTerm2, WezTerm, Ghostty, Kitty, and Warp support Shift+Enter natively.`,
    }
  }
  const input = {
    home: options.home ?? homedir(),
    platform: options.platform ?? process.platform,
    xdgConfigHome: options.xdgConfigHome ?? process.env.XDG_CONFIG_HOME,
    appData: options.appData ?? process.env.APPDATA,
  }
  if (terminal === "alacritty") {
    return { markConfigured: true, message: await installBindingsForAlacritty(input) }
  }
  if (terminal === "zed") {
    return { markConfigured: true, message: await installBindingsForZed(input.home) }
  }
  const editor = terminal === "cursor" ? "Cursor" : terminal === "windsurf" ? "Windsurf" : "VSCode"
  return {
    markConfigured: true,
    message: await installBindingsForVSCodeTerminal(editor, {
      home: input.home,
      platform: input.platform,
      askpassMain: options.askpassMain ?? process.env.VSCODE_GIT_ASKPASS_MAIN ?? "",
      path: options.path ?? process.env.PATH ?? "",
    }),
  }
}

async function installBindingsForVSCodeTerminal(
  editor: "VSCode" | "Cursor" | "Windsurf",
  input: { home: string; platform: NodeJS.Platform; askpassMain: string; path: string },
) {
  if (
    input.askpassMain.includes(".vscode-server") ||
    input.askpassMain.includes(".cursor-server") ||
    input.askpassMain.includes(".windsurf-server") ||
    input.path.includes(".vscode-server") ||
    input.path.includes(".cursor-server") ||
    input.path.includes(".windsurf-server")
  ) {
    return `Cannot install keybindings from a remote ${editor} session.\n\n${editor} keybindings must be installed on your local machine, not the remote server.\n\nTo install the Shift+Enter keybinding:\n1. Open ${editor} on your local machine (not connected to remote)\n2. Open the Command Palette (Cmd/Ctrl+Shift+P) → "Preferences: Open Keyboard Shortcuts (JSON)"\n3. Add this keybinding (the file must be a JSON array):\n\n[\n  {\n    "key": "shift+enter",\n    "command": "workbench.action.terminal.sendSequence",\n    "args": { "text": "\\u001b\\r" },\n    "when": "terminalFocus"\n  }\n]\n`
  }
  const editorDir = editor === "VSCode" ? "Code" : editor
  const userDir = join(
    input.home,
    input.platform === "win32"
      ? join("AppData", "Roaming", editorDir, "User")
      : input.platform === "darwin"
        ? join("Library", "Application Support", editorDir, "User")
        : join(".config", editorDir, "User"),
  )
  const keybindingsPath = join(userDir, "keybindings.json")
  await mkdir(userDir, { recursive: true })
  const existing = await readFile(keybindingsPath, "utf8").then((content) => ({ content, exists: true }), () => ({ content: "[]", exists: false }))
  const { parse } = await import("jsonc-parser")
  const keybindings = parse(existing.content)
  if (
    Array.isArray(keybindings) &&
    keybindings.some((binding) =>
      isRecord(binding) &&
      binding.key === "shift+enter" &&
      binding.command === "workbench.action.terminal.sendSequence" &&
      binding.when === "terminalFocus"
    )
  ) {
    return `Found existing ${editor} terminal Shift+Enter key binding. Remove it to continue.\nSee ${keybindingsPath}\n`
  }
  if (existing.exists && !(await backup(keybindingsPath))) {
    return `Error backing up existing ${editor} terminal keybindings. Bailing out.\nSee ${keybindingsPath}\n`
  }
  await writeFile(
    keybindingsPath,
    await addItemToJSONCArray(existing.content, {
      key: "shift+enter",
      command: "workbench.action.terminal.sendSequence",
      args: { text: "\u001b\r" },
      when: "terminalFocus",
    }),
    "utf8",
  )
  return `Installed ${editor} terminal Shift+Enter key binding\nSee ${keybindingsPath}\n`
}

async function installBindingsForAlacritty(input: {
  home: string
  platform: NodeJS.Platform
  xdgConfigHome?: string
  appData?: string
}) {
  const paths = [
    join(input.xdgConfigHome ?? join(input.home, ".config"), "alacritty", "alacritty.toml"),
    ...(input.platform === "win32" && input.appData
      ? [join(input.appData, "alacritty", "alacritty.toml")]
      : []),
  ]
  const candidates = await Promise.all(
    paths.map(async (path) => await readFile(path, "utf8").then((content) => ({ path, content }), () => null)),
  )
  const existing = candidates.find((candidate) => candidate !== null)
  const configPath = existing?.path ?? paths[0]!
  const content = existing?.content ?? ""
  if (content.includes('mods = "Shift"') && content.includes('key = "Return"')) {
    return `Found existing Alacritty Shift+Enter key binding. Remove it to continue.\nSee ${configPath}\n`
  }
  if (existing && !(await backup(configPath))) {
    return `Error backing up existing Alacritty config. Bailing out.\nSee ${configPath}\n`
  }
  if (!existing) await mkdir(dirname(configPath), { recursive: true })
  const prefix = content && !content.endsWith("\n") ? `${content}\n` : content
  await writeFile(
    configPath,
    `${prefix}\n[[keyboard.bindings]]\nkey = "Return"\nmods = "Shift"\nchars = "\\u001B\\r"\n`,
    "utf8",
  )
  return `Installed Alacritty Shift+Enter key binding\nYou may need to restart Alacritty for changes to take effect\nSee ${configPath}\n`
}

async function installBindingsForZed(home: string) {
  const directory = join(home, ".config", "zed")
  const keymapPath = join(directory, "keymap.json")
  await mkdir(directory, { recursive: true })
  const existing = await readFile(keymapPath, "utf8").then((content) => ({ content, exists: true }), () => ({ content: "[]", exists: false }))
  if (existing.content.includes("shift-enter")) {
    return `Found existing Zed Shift+Enter key binding. Remove it to continue.\nSee ${keymapPath}\n`
  }
  if (existing.exists && !(await backup(keymapPath))) {
    return `Error backing up existing Zed keymap. Bailing out.\nSee ${keymapPath}\n`
  }
  await writeFile(
    keymapPath,
    await addItemToJSONCArray(existing.content, {
      context: "Terminal", bindings: { "shift-enter": ["terminal::SendText", "\u001b\r"] },
    }),
    "utf8",
  )
  return `Installed Zed Shift+Enter key binding\nSee ${keymapPath}\n`
}

async function addItemToJSONCArray(content: string, item: unknown) {
  const { applyEdits, modify, parse } = await import("jsonc-parser")
  const clean = content.replace(/^\uFEFF/, "")
  const errors: ParseError[] = []
  const parsed: unknown = parse(clean, errors, { allowTrailingComma: true })
  if (errors.length > 0 || !Array.isArray(parsed)) throw new Error("Keybindings must be a valid JSONC array; existing configuration was not changed")
  const edits = modify(clean, [parsed.length], item, {
    formattingOptions: { insertSpaces: true, tabSize: 4 },
    isArrayInsertion: true,
  })
  return edits.length > 0 ? applyEdits(clean, edits) : JSON.stringify([...parsed, item], null, 4)
}

async function backup(path: string) {
  return await copyFile(path, `${path}.${randomBytes(4).toString("hex")}.bak`).then(() => true, () => false)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}
