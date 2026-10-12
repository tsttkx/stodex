// CLI aliases share one completion row. Keep legacy Web spellings searchable
// without presenting them as additional commands or changing their dispatch.
const aliases: Record<string, string> = {
  "allowed-tools": "permissions",
  plugins: "plugin",
  marketplace: "plugin",
  settings: "config",
  background: "bg",
  bashes: "tasks",
  continue: "resume",
  checkpoint: "rewind",
  reset: "clear",
  new: "clear",
  models: "model",
  ctx_viz: "context",
  skill: "skills",
}

export function webSlashCatalog<T extends { trigger: string; type: "builtin" | "custom" }>(commands: T[]) {
  const names = new Set(commands.map((item) => item.trigger.toLowerCase()))
  const rows = new Map<string, T & { aliases: string }>()
  const ordered = [
    ...commands.filter((item) => item.type === "builtin"),
    ...commands.filter((item) => item.type !== "builtin"),
  ]
  for (const command of ordered) {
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
