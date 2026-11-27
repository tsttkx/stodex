import path from "node:path"
import { fileURLToPath } from "node:url"
import { randomUUID } from "node:crypto"
import { link, lstat, mkdir, readFile, realpath, rename, unlink, writeFile } from "node:fs/promises"
import { applyEdits, modify } from "jsonc-parser"
import { Effect, RcMap } from "effect"
import { Config } from "@stodex-ai/core/config"
import { AgentV2 } from "@stodex-ai/core/agent"
import { Catalog } from "@stodex-ai/core/catalog"
import { CommandV2 } from "@stodex-ai/core/command"
import { Integration } from "@stodex-ai/core/integration"
import { Location } from "@stodex-ai/core/location"
import { LocationServiceMap } from "@stodex-ai/core/location-service-map"
import { Reference } from "@stodex-ai/core/reference"
import { SkillV2 } from "@stodex-ai/core/skill"
import { ConfigMarkdown } from "@stodex-ai/core/config/markdown"
import { Flock } from "@stodex-ai/core/util/flock"
import { readPersonalManifest, personalPluginId } from "@stodex-ai/core/plugin/marketplace"
import { ConfigParse } from "@/config/parse"
import { isRecord } from "@/util/record"
import type { ResourceInput, ResourceOrigin } from "@/server/routes/instance/httpapi/groups/plugins"

type Input = typeof ResourceInput.Type
const missing = (error: NodeJS.ErrnoException) => error.code === "ENOENT"
const inside = (folder: string, file: string) => {
  const relative = path.relative(folder, file)
  return relative !== ".." && !relative.startsWith(".." + path.sep) && !path.isAbsolute(relative)
}

export function resourceFile(root: string, config: string, input: Input) {
  if (input.kind === "hook") {
    const action = input.config
    const body = action.type === "command" ? action.command : action.type === "http" ? action.url : action.prompt
    if (!body.trim()) throw new Error("Enter a hook action")
    if (
      action.type === "http" &&
      (!URL.canParse(action.url) || !["http:", "https:"].includes(new URL(action.url).protocol))
    )
      throw new Error("Invalid hook URL")
    return config
  }
  if (input.kind === "skill-directory") return config
  if (
    !/^[\p{L}\p{N}][\p{L}\p{N}_.-]*$/u.test(input.name) ||
    /[. ]$/.test(input.name) ||
    /^(?:con|prn|aux|nul|com\d|lpt\d)(?:\.|$)/i.test(input.name) ||
    ["constructor", "prototype", "__proto__"].includes(input.name)
  )
    throw new Error("Invalid resource name")
  if (input.kind === "mcp") return config
  if (!input.content.trim() || (input.kind === "skill" && !input.description.trim()))
    throw new Error("Enter a description and resource content")
  return input.kind === "skill"
    ? path.join(root, "skills", input.name, "SKILL.md")
    : path.join(root, "commands", input.name + ".md")
}

export async function createResources(root: string, config: string, resources: readonly Input[]) {
  const files = resources.map((row) => resourceFile(root, config, row))
  if (resources.length > 1 && !resources.every((row) => row.kind === "mcp"))
    throw new Error("Only MCP imports accept multiple servers at once")
  const file = files[0]
  if (!file) throw new Error("Missing resource")
  await mkdir(root, { recursive: true })
  const resolved = await realpath(root)
  const parent = path.dirname(file)
  // A symlink in a project cannot redirect a settings write out of its chosen root.
  let dir = root
  for (const part of path.relative(root, parent).split(path.sep).filter(Boolean)) {
    dir = path.join(dir, part)
    await mkdir(dir).catch((error) => {
      if (error.code !== "EEXIST") throw error
    })
    if (!inside(resolved, await realpath(dir))) throw new Error("Resource directory lies outside the selected settings")
  }
  return Flock.withLock(
    "config-file:" + (process.platform === "win32" ? path.resolve(file).toLowerCase() : file),
    async () => {
      const stat = await lstat(file).catch((error) => {
        if (!missing(error)) throw error
      })
      if (stat && !stat.isFile()) throw new Error("Invalid settings file")
      const first = resources[0]!
      const markdown = first.kind === "skill" || first.kind === "command" || first.kind === "command-markdown"
      if (markdown && stat) throw new Error("A resource already exists at " + file)
      if (first.kind === "command-markdown" && !ConfigMarkdown.parse(first.content).content.trim())
        throw new Error("Enter a command template")
      let text =
        first.kind === "command-markdown"
          ? first.content
          : markdown
            ? [
                "---",
                "name: " + JSON.stringify(first.name),
                "description: " + JSON.stringify(first.description),
                "---",
                "",
                first.content.trim(),
                "",
              ].join("\n")
            : stat
              ? await readFile(file, "utf8")
              : "{}"
      if (!markdown) {
        for (const row of resources) {
          const doc = ConfigParse.jsonc(text, file)
          if (!isRecord(doc)) throw new Error("Invalid configuration file")
          const edit = (keys: (string | number)[], value: unknown) =>
            applyEdits(text, modify(text, keys, value, { formattingOptions: { insertSpaces: true, tabSize: 2 } }))
          if (row.kind === "skill-directory") {
            if (!path.isAbsolute(row.directory)) throw new Error("Select an absolute skill directory")
            const folder = await realpath(row.directory)
            const manifest = path.join(folder, "SKILL.md")
            const file = await lstat(manifest)
            if (!file.isFile() || file.size > 1_000_000) throw new Error("Select a folder containing SKILL.md")
            const skill = ConfigMarkdown.parse(await readFile(manifest, "utf8"))
            if (!skill.data?.name || !skill.data.description || !skill.content.trim())
              throw new Error("SKILL.md requires a name, description and instructions")
            if (doc.skills !== undefined && !isRecord(doc.skills) && !Array.isArray(doc.skills))
              throw new Error("Invalid skill configuration")
            const paths = isRecord(doc.skills) ? doc.skills.paths : doc.skills
            if (paths !== undefined && !Array.isArray(paths)) throw new Error("Invalid skill paths")
            if (
              Array.isArray(paths) &&
              paths.some((value) => typeof value === "string" && path.resolve(value) === folder)
            )
              return { files: [config] }
            const key = Array.isArray(doc.skills) ? ["skills"] : ["skills", "paths"]
            text = Array.isArray(paths) ? edit([...key, paths.length], folder) : edit(key, [folder])
          }
          if (row.kind === "mcp") {
            if (doc.mcp !== undefined && !isRecord(doc.mcp)) throw new Error("Invalid MCP configuration")
            const v2 = isRecord(doc.mcp) && isRecord(doc.mcp.servers)
            const servers = v2 && isRecord(doc.mcp) ? doc.mcp.servers : doc.mcp
            if (isRecord(servers) && Object.hasOwn(servers, row.name))
              throw new Error("An MCP server named " + row.name + " already exists")
            if (
              row.config.type === "local"
                ? !row.config.command[0]?.trim()
                : !URL.canParse(row.config.url) ||
                  !(row.config.type === "websocket" ? ["ws:", "wss:"] : ["http:", "https:"]).includes(
                    new URL(row.config.url).protocol,
                  )
            )
              throw new Error("Invalid MCP command or URL")
            const { enabled, timeout, ...connection } = row.config
            const value = v2
              ? {
                  ...connection,
                  disabled: enabled === undefined ? undefined : !enabled,
                  timeout: timeout ? { request: timeout } : undefined,
                }
              : row.config
            text = edit(v2 ? ["mcp", "servers", row.name] : ["mcp", row.name], value)
          }
          if (row.kind === "hook") {
            if (doc.hooks !== undefined && !isRecord(doc.hooks)) throw new Error("Invalid hooks configuration")
            const groups = isRecord(doc.hooks) ? doc.hooks[row.event] : undefined
            if (groups !== undefined && !Array.isArray(groups)) throw new Error("Invalid event matchers")
            const group = { ...(row.matcher.trim() ? { matcher: row.matcher.trim() } : {}), hooks: [row.config] }
            if (
              Array.isArray(groups) &&
              groups.some(
                (g) =>
                  isRecord(g) &&
                  (g.matcher || "") === row.matcher.trim() &&
                  Array.isArray(g.hooks) &&
                  g.hooks.some((h) => JSON.stringify(h) === JSON.stringify(row.config)),
              )
            )
              throw new Error("This hook already exists")
            text = Array.isArray(groups)
              ? edit(["hooks", row.event, groups.length], group)
              : edit(["hooks", row.event], [group])
          }
        }
      }
      const temp = path.join(parent, ".resource-" + randomUUID())
      try {
        await writeFile(temp, text, { flag: "wx", mode: stat?.mode ?? 0o600 })
        if (markdown) await link(temp, file)
        else await rename(temp, file)
      } finally {
        await unlink(temp).catch((error) => {
          if (!missing(error)) throw error
        })
      }
      return { files: [file] }
    },
  )
}

export const reloadResourceCatalogs = Effect.fn("PluginHttpApi.reloadResourceCatalogs")(function* (
  current: Location.Ref,
  root: string,
  scope: "global" | "project",
  resources?: readonly Input[],
) {
  const locations = yield* LocationServiceMap.Service
  const active = yield* RcMap.keys(locations.rcMap)
  const targets = new Map([current, ...active]
    .filter(ref => scope === "global" || ref === current || inside(root, ref.directory))
    .map(ref => [JSON.stringify([path.resolve(ref.directory), ref.workspaceID]), ref]))
  const refresh = Effect.gen(function* () {
    const config = yield* Config.Service
    if (config.reload) yield* config.reload()
    if (!resources) {
      const agents = yield* AgentV2.Service
      yield* agents.reload()
      const catalog = yield* Catalog.Service
      yield* catalog.reload()
    }
    if (!resources || resources.some(row => row.kind.startsWith("command"))) {
      const commands = yield* CommandV2.Service
      yield* commands.reload()
    }
    if (!resources || resources.some(row => row.kind === "mcp")) {
      const integrations = yield* Integration.Service
      yield* integrations.reload()
    }
    if (!resources) {
      const reference = yield* Reference.Service
      yield* reference.reload()
    }
    if (!resources || resources.some(row => row.kind === "skill" || row.kind === "skill-directory")) {
      const skills = yield* SkillV2.Service
      yield* skills.reload()
    }
  })
  // The v2 routes retain Location services independently of legacy Instance teardown.
  yield* Effect.forEach(targets.values(), ref => refresh.pipe(Effect.provide(locations.get(ref)), Effect.orDie),
    { concurrency: 4, discard: true })
})

export const resourceOrigins = Effect.fn("PluginHttpApi.resourceOrigins")(function* (
  data: string,
  configDirectory: string,
) {
  const config = yield* Config.Service
  const entries = yield* config.entries()
  const scope = (file: string) => (inside(configDirectory, file) ? ("global" as const) : ("project" as const))
  const rows: ResourceOrigin[] = []
  for (const entry of entries) {
    if (entry.type !== "document") continue
    for (const ref of entry.info.plugins ?? []) {
      const spec = typeof ref === "string" ? ref : ref.package
      if (!spec.startsWith("file:") && !path.isAbsolute(spec)) continue
      const folder = spec.startsWith("file:") ? fileURLToPath(spec) : spec
      const personal = personalPluginId(data, spec)
      const manifest = personal
        ? yield* Effect.promise(() => readPersonalManifest(folder).catch(() => undefined))
        : undefined
      rows.push({
        kind: "plugin",
        name: manifest?.displayName || path.basename(folder),
        path: folder,
        scope: scope(entry.path ?? configDirectory),
      })
    }
  }
  for (const entry of entries) {
    if (entry.type === "directory") {
      rows.push({ kind: "directory", name: path.basename(entry.path), path: entry.path, scope: scope(entry.path) })
      const files = yield* Effect.promise(async () =>
        Array.fromAsync(new Bun.Glob("{command,commands}/**/*.md").scan({ cwd: entry.path })).catch(() => []),
      )
      for (const file of files)
        rows.push({
          kind: "command",
          name: file
            .replaceAll("\\", "/")
            .replace(/^commands?\//, "")
            .replace(/\.md$/, ""),
          path: path.join(entry.path, file),
          scope: scope(entry.path),
        })
      continue
    }
    const file = entry.path
    if (!file) continue
    const owner = rows.find((row) => row.kind === "plugin" && inside(row.path, file))
    for (const directory of entry.info.skills ?? [])
      rows.push({
        kind: "directory",
        name: "skills",
        path: path.resolve(path.dirname(file), directory),
        scope: owner?.scope ?? scope(file),
        plugin: owner?.name,
      })
    for (const kind of ["mcp", "command"] as const)
      for (const name of Object.keys((kind === "mcp" ? entry.info.mcp?.servers : entry.info.commands) ?? {}))
        rows.push({ kind, name, path: file, scope: owner?.scope ?? scope(file), plugin: owner?.name })
  }
  return rows
})
