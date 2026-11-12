// CLI aliases share one completion row. Keep legacy Web spellings searchable
// without presenting them as additional commands or changing their dispatch.
const aliases: Record<string, string> = {
  agent: "agents",
  "allowed-tools": "permissions",
  plugins: "plugin",
  marketplace: "plugin",
  settings: "config",
  background: "bg",
  bashes: "tasks",
  continue: "resume",
  sessions: "resume",
  checkpoint: "rewind",
  reset: "clear",
  new: "clear",
  models: "model",
  ctx_viz: "context",
  skill: "skills",
}

// These control the CLI process, its editor or terminal chrome. The Web has
// no equivalent handler; they must not fall through to model prompt admission.
const terminalCommands = new Set([
  "exit",
  "quit",
  "terminal-setup",
  "statusline",
  "vim",
  "color",
  "heapdump",
  "ide",
  "session",
  "remote",
  "fast",
  "usage",
  "output-style",
])

export function isTerminalSlashCommand(command: { trigger: string; source?: string }) {
  return (
    !["skill", "mcp", "workflow"].includes(command.source ?? "") && terminalCommands.has(command.trigger.toLowerCase())
  )
}

export function webSlashCatalog<T extends { trigger: string; type: "builtin" | "custom"; source?: string }>(
  commands: T[],
) {
  const names = new Set(commands.map((item) => item.trigger.toLowerCase()))
  const rows = new Map<string, T & { aliases: string }>()
  const ordered = [
    ...commands.filter((item) => item.type === "builtin"),
    ...commands.filter((item) => item.type !== "builtin"),
  ]
  for (const command of ordered) {
    if (isTerminalSlashCommand(command)) continue
    const name = command.trigger.toLowerCase()
    const canonical = aliases[name] && names.has(aliases[name]) ? aliases[name] : name
    if (canonical !== name) continue
    if (rows.has(canonical)) continue
    rows.set(canonical, {
      ...command,
      aliases: Object.entries(aliases)
        .filter(([, target]) => target === canonical)
        .map(([alias]) => alias)
        .join(" "),
    })
  }
  return [...rows.values()]
}
