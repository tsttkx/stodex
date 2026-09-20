import { expect, test } from "bun:test"
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { setupClaudeTerminal } from "../src-ink/claude-terminal-setup"
import { parse } from "jsonc-parser"

test("Zed terminal setup preserves existing JSONC bindings and comments", async () => {
  const root = await mkdtemp(join(tmpdir(), "stodex-terminal-zed-jsonc-"))
  try {
    const directory = join(root, ".config", "zed")
    const file = join(directory, "keymap.json")
    const original = '[\n // keep custom shortcuts\n {"context":"Editor", "bindings":{"ctrl-j":"editor::MoveDown"}},\n]\n'
    await mkdir(directory, { recursive: true })
    await writeFile(file, original)
    await setupClaudeTerminal({ terminal: "zed", home: root, platform: "linux" })
    const content = await readFile(file, "utf8")
    expect(content).toContain("// keep custom shortcuts")
    expect(parse(content)).toEqual([
      { context: "Editor", bindings: { "ctrl-j": "editor::MoveDown" } },
      { context: "Terminal", bindings: { "shift-enter": ["terminal::SendText", "\u001b\r"] } },
    ])
    const backup = (await readdir(directory)).find((name) => name.endsWith(".bak"))!
    expect(await readFile(join(directory, backup), "utf8")).toBe(original)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test.each(["vscode", "zed"])("%s setup does not replace malformed configuration", async (terminal) => {
  const root = await mkdtemp(join(tmpdir(), "stodex-terminal-invalid-"))
  try {
    const directory = terminal === "zed" ? join(root, ".config", "zed") : join(root, ".config", "Code", "User")
    const file = join(directory, terminal === "zed" ? "keymap.json" : "keybindings.json")
    await mkdir(directory, { recursive: true })
    for (const content of ['{"invalid":"not an array"}', '[{"key":"ctrl-j", "command":}]']) {
      await writeFile(file, content)
      await expect(setupClaudeTerminal({ terminal, home: root, platform: "linux", askpassMain: "", path: "" })).rejects.toThrow("valid JSONC array")
      expect(await readFile(file, "utf8")).toBe(content)
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test("Claude terminal setup preserves VS Code JSONC, backs it up, and remains idempotent", async () => {
  const root = await mkdtemp(join(tmpdir(), "stodex-terminal-vscode-"))
  try {
    const directory = join(root, "AppData", "Roaming", "Code", "User")
    const keybindings = join(directory, "keybindings.json")
    await mkdir(directory, { recursive: true })
    await writeFile(keybindings, '[\n  // preserve this comment\n  { "key": "ctrl+k", "command": "test" }\n]\n')

    const installed = await setupClaudeTerminal({
      terminal: "vscode",
      home: root,
      platform: "win32",
      askpassMain: "",
      path: "",
    })
    const content = await readFile(keybindings, "utf8")
    expect(installed).toMatchObject({ markConfigured: true })
    expect(installed.message).toContain("Installed VSCode terminal Shift+Enter key binding")
    expect(content).toContain("// preserve this comment")
    expect(content).toContain('"key": "shift+enter"')
    expect(content).toContain('"text": "\\u001b\\r"')
    expect((await readdir(directory)).filter((file) => file.endsWith(".bak"))).toHaveLength(1)

    const repeated = await setupClaudeTerminal({
      terminal: "vscode",
      home: root,
      platform: "win32",
      askpassMain: "",
      path: "",
    })
    expect(repeated.message).toContain("Found existing VSCode terminal Shift+Enter key binding")
    expect((await readFile(keybindings, "utf8")).match(/shift\+enter/g)).toHaveLength(1)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test("Claude terminal setup writes the source Alacritty and Zed bindings", async () => {
  const root = await mkdtemp(join(tmpdir(), "stodex-terminal-configs-"))
  try {
    const alacritty = await setupClaudeTerminal({
      terminal: "alacritty",
      home: root,
      platform: "linux",
      xdgConfigHome: join(root, "xdg"),
    })
    expect(alacritty.message).toContain("Installed Alacritty Shift+Enter key binding")
    expect(await readFile(join(root, "xdg", "alacritty", "alacritty.toml"), "utf8")).toContain(
      'chars = "\\u001B\\r"',
    )

    const zed = await setupClaudeTerminal({ terminal: "zed", home: root, platform: "linux" })
    expect(zed.message).toContain("Installed Zed Shift+Enter key binding")
    expect(JSON.parse(await readFile(join(root, ".config", "zed", "keymap.json"), "utf8"))).toEqual([
      { context: "Terminal", bindings: { "shift-enter": ["terminal::SendText", "\u001b\r"] } },
    ])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test("Claude terminal setup reports native CSI-u and unsupported terminals without writing configuration", async () => {
  expect(await setupClaudeTerminal({ terminal: "WezTerm" })).toEqual({
    markConfigured: false,
    message: "Shift+Enter is natively supported in WezTerm.\n\nNo configuration needed. Just use Shift+Enter to add newlines.",
  })
  const unsupported = await setupClaudeTerminal({ terminal: "Windows_Terminal", platform: "win32" })
  expect(unsupported.markConfigured).toBe(false)
  expect(unsupported.message).toContain("Terminal setup cannot be run from Windows_Terminal")
  expect(unsupported.message).toContain("backslash (\\) + return")
})
