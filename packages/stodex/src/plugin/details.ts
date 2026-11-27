import { readdir, readFile, realpath } from "node:fs/promises"
import path from "node:path"
import { parse, type ParseError } from "jsonc-parser"
import { ConfigMarkdown } from "@stodex-ai/core/config/markdown"
import { isRecord } from "@/util/record"

type Contribution = { name: string; description?: string }

function object(value: unknown): Record<string, unknown> {
  return isRecord(value) ? value : {}
}

function field(value: unknown) {
  return typeof value === "string" && value.trim() ? value.trim() : undefined
}

// Inspection must not initialize a project in the selected directory or import its plugin.
export async function readPluginDetails(folder: string, signal: AbortSignal) {
  if (!path.isAbsolute(folder)) throw new Error("Expected an absolute plugin directory")
  const root = await realpath(folder)
  const within = async (name: string) => {
    signal.throwIfAborted()
    const file = await realpath(path.join(root, name))
    const relative = path.relative(root, file)
    if (relative === ".." || relative.startsWith(".." + path.sep) || path.isAbsolute(relative)) {
      throw new Error("Plugin declaration is outside its directory")
    }
    return file
  }
  const children = await readdir(root, { withFileTypes: true })
  const fromRoot = (name: string) => children.some((entry) => entry.isFile() && entry.name === name)
  const read = async (name: string) => readFile(await within(name), { encoding: "utf8", signal })
  const readJson = async (name: string) => {
    const errors: ParseError[] = []
    const value: unknown = parse((await read(name)).replace(/^\uFEFF/, ""), errors, { allowTrailingComma: true })
    if (errors.length) throw new Error("Invalid plugin declaration: " + name)
    return object(value)
  }
  const configs = ["opencode.json", "opencode.jsonc", "stodex.json", "stodex.jsonc", ".mcp.json"].filter(fromRoot)
  const [manifest, declarations] = await Promise.all([
    fromRoot("package.json") ? readJson("package.json") : object(undefined),
    Promise.all(configs.map(async (name) => ({ name, data: await readJson(name) }))),
  ])
  const entries = {
    mcp: new Map<string, Contribution>(), skills: new Map<string, Contribution>(),
    commands: new Map<string, Contribution>(), agents: new Map<string, Contribution>(),
  }
  const add = (group: keyof typeof entries, name: string, description?: string) => {
    const text = description || entries[group].get(name)?.description
    entries[group].set(name, text ? { name, description: text } : { name })
  }
  for (const { name, data } of declarations) {
    const servers = name === ".mcp.json" ? data.mcpServers ?? data : data.mcp
    for (const [key, server] of Object.entries(object(servers))) {
      if (isRecord(server)) add("mcp", key)
    }
    for (const [key, value] of Object.entries(object(data.command ?? data.commands))) add("commands", key, field(object(value).description))
    for (const [key, value] of Object.entries(object(data.agent ?? data.agents))) {
      const agent = object(value)
      if (agent.mode !== "primary" && agent.disable !== true) add("agents", key, field(agent.description))
    }
  }
  const names: Record<string, "skills" | "commands" | "agents"> = {
    skill: "skills", skills: "skills", agent: "agents", agents: "agents", command: "commands", commands: "commands",
  }
  const pending = children.flatMap((entry) => entry.isDirectory() && Object.hasOwn(names, entry.name)
    ? [{ group: names[entry.name], dir: entry.name, prefix: "" }] : [])
  for (let i = 0; i < pending.length; i++) {
    const { group, dir, prefix } = pending[i]
    const files = await readdir(await within(dir), { withFileTypes: true })
    const docs = files.filter((entry) => entry.isFile() && (group === "skills" ? entry.name === "SKILL.md" : /\.md$/i.test(entry.name)))
    for (let offset = 0; offset < docs.length; offset += 8) {
      await Promise.all(docs.slice(offset, offset + 8).map(async (entry) => {
        const content = await read(path.join(dir, entry.name))
        const data = object(ConfigMarkdown.parseOption(content)?.data)
        if (group === "agents" && (data.mode === "primary" || data.disable === true)) return
        const fallback = group === "skills" ? path.basename(dir) : prefix + entry.name.replace(/\.md$/i, "")
        add(group, field(data.name) ?? fallback, field(data.description))
      }))
    }
    if (group === "skills" && docs.length) continue
    for (const entry of files) {
      if (!entry.isDirectory() || entry.name.startsWith(".") || entry.name === "node_modules") continue
      pending.push({ group, dir: path.join(dir, entry.name), prefix: prefix + entry.name + ":" })
    }
  }
  const sorted = (group: keyof typeof entries) => [...entries[group].values()].sort((a, b) => a.name.localeCompare(b.name))
  const publisher = field(object(manifest.author).name) ?? field(manifest.author)?.replace(/\s*[<(].*$/, "")
  const version = field(manifest.version)
  return {
    ...(publisher && { publisher }), ...(version && { version }),
    contributions: { mcp: sorted("mcp"), skills: sorted("skills"), commands: sorted("commands"), agents: sorted("agents") },
  }
}
