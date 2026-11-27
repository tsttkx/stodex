import { createHash, randomUUID } from "node:crypto"
import { lstat, mkdir, readFile, readdir, realpath, rename, unlink, writeFile } from "node:fs/promises"
import path from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { Effect, Schema } from "effect"
import { Flock } from "../util/flock"
import { ConfigMCPV1 } from "../v1/config/mcp"
import { MarketLimit, MarketServer } from "./market-source"

// Personal packages contain declarations. Only explicitly installed packages enter a Location's config.
export const Resource = Schema.Struct({
  kind: Schema.Literals(["skill", "prompt", "agent"]),
  name: Schema.String,
  description: Schema.String,
  content: Schema.String,
})
export type Resource = typeof Resource.Type

export const MarketSubmission = Schema.Struct({
  format: Schema.Literal("stodex-plugin-v1"),
  name: Schema.String,
  displayName: Schema.String,
  version: Schema.String,
  description: Schema.String,
  resources: Schema.Array(Resource),
})

export const PersonalManifest = Schema.Struct({
  name: Schema.String,
  displayName: Schema.String,
  description: Schema.String,
  version: Schema.String,
  stodex: Schema.Struct({
    format: Schema.Literal("resources-v1"),
    revision: Schema.String,
    listed: Schema.Boolean,
    source: Schema.optional(Schema.String),
    origin: Schema.optional(Schema.String),
    adapted: Schema.optional(Schema.Literal(1)),
    mcp: Schema.optional(Schema.Record(Schema.String, ConfigMCPV1.Info)),
    servers: Schema.optional(Schema.Array(MarketServer)),
    unavailable: Schema.optional(Schema.Array(MarketLimit)),
    resources: Schema.Array(Resource),
  }),
})
export type PersonalManifest = typeof PersonalManifest.Type
const decode = Schema.decodeUnknownSync(Schema.fromJsonString(PersonalManifest))

export const PublishInput = Schema.Struct({
  id: Schema.String.annotate({ description: "Stable lowercase plugin identifier, e.g. release-notes. Reuse it to add resources." }),
  name: Schema.String.annotate({ description: "Display name in the user's language" }),
  description: Schema.String,
  resources: Schema.optional(Schema.Array(Resource).annotate({ description: "New skills, slash prompts ($ARGUMENTS) or delegated subagents. Supply their actual instructions. Existing unrelated resources are retained." })),
  source: Schema.optional(Schema.String.annotate({ description: "For a code plugin instead of a resource bundle: an existing package directory in this project with a server or TUI entrypoint. Relative to the current project." })),
  expectedRevision: Schema.optional(Schema.String.annotate({ description: "Returned revision required to change existing content or metadata. Adding new names does not require it." })),
})
export type PublishInput = typeof PublishInput.Type
export const Listing = Schema.Struct({ id: Schema.String, name: Schema.String, description: Schema.String, spec: Schema.String, revision: Schema.String })
export const publishDescription = "Create a plugin directly from this conversation and publish it to the user's personal Stodex plugin marketplace. Call when asked to create or extend a plugin, reusable skill, slash prompt, or subagent. Supply finished resource content, or author a normal code plugin first and pass its local package directory. A successful call lists the plugin automatically; installation is a separate user action."
const subscribers = new Set<(data: string, id: string) => Promise<void>>()

// Invalidate live resource catalogs without disposing a Location or interrupting the authoring chat.
export function onPersonalPluginEdit(data: string, reload: (id: string) => Effect.Effect<void>) {
  return Effect.acquireRelease(Effect.sync(() => {
    const listener = (profile: string, id: string) => profile === data ? Effect.runPromise(reload(id)) : Promise.resolve()
    subscribers.add(listener)
    return listener
  }), (listener) => Effect.sync(() => { subscribers.delete(listener) })).pipe(Effect.asVoid)
}

export function listing(folder: string, manifest: PersonalManifest) {
  return { id: path.basename(folder).slice(4), name: manifest.displayName, description: manifest.description,
    spec: manifest.stodex.source ?? pathToFileURL(folder).href, revision: manifest.stodex.revision }
}

export function marketplaceRoot(data: string) {
  return path.join(data, "marketplace", "plugins")
}

export function validResourceName(name: string) {
  return name.length <= 64 && /^[\p{L}\p{N}]+(?:[-_][\p{L}\p{N}]+)*$/u.test(name)
}

export function personalPluginId(data: string, spec: string) {
  if (!spec.startsWith("file:") && !path.isAbsolute(spec)) return
  const file = spec.startsWith("file:") ? URL.parse(spec) : undefined
  if (spec.startsWith("file:") && (!file || file.search || file.hash || /%2f|%5c/i.test(file.pathname))) return
  let folder: string
  try {
    folder = path.resolve(file ? fileURLToPath(file) : spec)
  } catch {
    return
  }
  if (path.relative(marketplaceRoot(data), path.dirname(folder)) !== "") return
  const name = path.basename(folder)
  const id = name.slice(4)
  if (name.startsWith("pkg-") && id === id.normalize("NFKC").toLowerCase() && validResourceName(id)) return id
}

export function personalPluginFolder(data: string, id: string) {
  const canonical = id.normalize("NFKC")
  if (!validResourceName(canonical) || canonical !== canonical.toLowerCase()) throw new Error("Use a lowercase plugin ID with letters, numbers, hyphens or underscores.")
  return path.join(marketplaceRoot(data), "pkg-" + canonical)
}

export async function readPersonalManifest(folder: string) {
  return decode(await readFile(path.join(folder, "package.json"), "utf8"))
}

function missing(error: unknown) {
  return typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT"
}

export async function personalCatalog(data: string) {
  const root = marketplaceRoot(data)
  const dirs = await readdir(root, { withFileTypes: true }).catch((error: unknown) => {
    if (missing(error)) return []
    throw error
  })
  const entries = await Promise.all(dirs.filter((dir) => dir.isDirectory() && personalPluginId(data, path.join(root, dir.name))).map(async (dir) => {
    const folder = path.join(root, dir.name)
    const result = await readPersonalManifest(folder).catch((error: unknown) => {
      if (missing(error)) return
      return { error: `Could not read personal plugin ${dir.name.slice(4)}: ${String(error)}` }
    })
    if (!result) return
    if ("error" in result) return result
    if (result.stodex.listed) return { item: listing(folder, result) }
  }))
  return {
    items: entries.flatMap((entry) => entry && "item" in entry ? [entry.item] : []).sort((a, b) => a.name.localeCompare(b.name)),
    errors: entries.flatMap((entry) => entry && "error" in entry ? [entry.error] : []),
  }
}

// Atomic manifest replacement publishes a complete revision. Never follow links when creating package contents.
async function ownedDirectory(directory: string) {
  await mkdir(directory).catch((error: NodeJS.ErrnoException) => { if (error.code !== "EEXIST") throw error })
  if (!(await lstat(directory)).isDirectory()) throw new Error(`Not a plugin directory: ${directory}`)
}

async function commitManifest(folder: string, manifest: PersonalManifest) {
  const temporary = path.join(folder, randomUUID() + ".tmp")
  try {
    await writeFile(temporary, JSON.stringify(manifest, null, 2) + "\n", { flag: "wx" })
    await rename(temporary, path.join(folder, "package.json"))
  } finally {
    await unlink(temporary).catch((error: unknown) => { if (!missing(error)) throw error })
  }
}

export async function publishPersonalPlugin(data: string, directory: string, input: PublishInput) {
  const folder = personalPluginFolder(data, input.id)
  const id = input.id.normalize("NFKC")
  const name = input.name.trim()
  const description = input.description.trim()
  if (!name || !description) throw new Error("A plugin name and description are required.")
  const incoming = input.resources ?? []
  if ((!incoming.length && !input.source) || (incoming.length && input.source)) throw new Error("Supply resources or a local code plugin directory.")
  const keys = new Set<string>()
  for (const resource of incoming) {
    if (!validResourceName(resource.name) || !resource.description.trim() || !resource.content.trim()) throw new Error("Each resource needs a valid name, description and instructions.")
    if (keys.has(resource.name)) throw new Error(`Duplicate resource: ${resource.name}`)
    keys.add(resource.name)
  }
  const source = input.source ? await localCodePlugin(directory, input.source) : undefined
  await mkdir(data, { recursive: true })
  await ownedDirectory(path.join(data, "marketplace"))
  await ownedDirectory(marketplaceRoot(data))
  return Flock.withLock("personal-plugin:" + folder, async () => {
    await ownedDirectory(folder)
    const previous = await readPersonalManifest(folder).catch((error: unknown) => { if (!missing(error)) throw error })
    const old = previous?.stodex
    if (old?.origin) throw new Error("This plugin belongs to an external marketplace.")
    if (previous && old?.source !== source) throw new Error("This plugin ID already belongs to a different source.")
    if (input.expectedRevision && input.expectedRevision !== old?.revision) throw new Error(`Plugin changed. Current revision: ${old?.revision ?? "(missing)"}`)
    const resources = new Map(old?.resources.map((item) => [item.name, item]))
    const mayReplace = previous && input.expectedRevision === old?.revision
    if (previous && !mayReplace && (previous.displayName !== name || previous.description !== description))
      throw new Error(`Plugin ID already exists. To change its metadata, use expectedRevision ${old?.revision}`)
    for (const item of incoming) {
      const existing = resources.get(item.name)
      if (existing && !mayReplace && (item.kind !== existing.kind || item.description !== existing.description || item.content !== existing.content))
        throw new Error(`Resource ${item.name} already exists. To replace its content, use expectedRevision ${old?.revision}`)
      resources.set(item.name, item)
    }
    const next = [...resources.values()]
    if (old?.listed && previous?.displayName === name && previous.description === description && JSON.stringify(old.resources) === JSON.stringify(next))
      return { ...listing(folder, previous), changed: false }
    for (const item of incoming.filter((item) => item.kind === "skill")) {
      await ownedDirectory(path.join(folder, "skills"))
      const target = skillDirectory(folder, item)
      await ownedDirectory(target)
      const file = path.join(target, "SKILL.md")
      const body = `---\nname: ${JSON.stringify(id + ":" + item.name)}\ndescription: ${JSON.stringify(item.description)}\n---\n\n${item.content}\n`
      const temp = path.join(target, randomUUID() + ".tmp")
      try {
        await writeFile(temp, body, { flag: "wx" })
        await rename(temp, file)
      } finally {
        await unlink(temp).catch((error: unknown) => { if (!missing(error)) throw error })
      }
    }
    const manifest: PersonalManifest = {
      name: "stodex-personal-" + id, displayName: name, description, version: "1.0.0",
      stodex: { format: "resources-v1", listed: true, revision: randomUUID(), resources: next, source },
    }
    await commitManifest(folder, manifest)
    if (previous && !source) await Promise.all([...subscribers].map((notify) => notify(data, id)))
    return { ...listing(folder, manifest), changed: true }
  })
}

async function localCodePlugin(directory: string, input: string) {
  const root = await realpath(directory)
  const target = await realpath(path.resolve(root, input))
  const rel = path.relative(root, target)
  if (rel === ".." || rel.startsWith(".." + path.sep) || path.isAbsolute(rel)) throw new Error("The code plugin must be in the current project.")
  const metadata: unknown = JSON.parse(await readFile(path.join(target, "package.json"), "utf8"))
  if (!metadata || typeof metadata !== "object" || (!("main" in metadata && typeof metadata.main === "string" && metadata.main.trim()) &&
    !("exports" in metadata && metadata.exports && typeof metadata.exports === "object" && ("./server" in metadata.exports || "./tui" in metadata.exports))))
    throw new Error("The package must declare a Stodex server or TUI entrypoint.")
  return pathToFileURL(target).href
}

export async function unlistPersonalPlugin(data: string, id: string, revision: string) {
  const folder = personalPluginFolder(data, id)
  return Flock.withLock("personal-plugin:" + folder, async () => {
    for (const directory of [path.join(data, "marketplace"), marketplaceRoot(data), folder]) {
      if (!(await lstat(directory)).isDirectory()) throw new Error("Invalid plugin directory.")
    }
    const manifest = await readPersonalManifest(folder)
    if (manifest.stodex.revision !== revision) throw new Error("This plugin has changed. Refresh the marketplace.")
    await commitManifest(folder, { ...manifest, stodex: { ...manifest.stodex, listed: false, revision: randomUUID() } })
  })
}

export function skillDirectory(folder: string, resource: Resource) {
  // A manifest switch never exposes a skill whose new Markdown is still being written.
  const digest = createHash("sha256").update(JSON.stringify([resource.name, resource.description, resource.content])).digest("hex")
  return path.join(folder, "skills", digest)
}

export async function installedPersonalResources(data: string, specs: readonly string[]) {
  const ids = new Set(specs.map((spec) => personalPluginId(data, spec)).filter((id) => id !== undefined))
  const bundles = await Promise.all([...ids].map(async (id) => {
    const folder = personalPluginFolder(data, id)
    const manifest = await readPersonalManifest(folder).catch(() => undefined)
    if (!manifest) return
    const command: Record<string, { template: string; description: string }> = {}
    const agent: Record<string, { mode: "subagent"; prompt: string; description: string }> = {}
    const paths: string[] = []
    for (const resource of manifest.stodex.resources) {
      if (!validResourceName(resource.name)) continue
      const name = id + ":" + resource.name
      if (resource.kind === "skill") paths.push(manifest.stodex.adapted
        ? path.join(folder, "source", "skills", resource.name)
        : skillDirectory(folder, resource))
      if (resource.kind === "prompt") command[name] = { template: resource.content, description: resource.description }
      if (resource.kind === "agent") agent[name] = { mode: "subagent", prompt: resource.content, description: resource.description }
    }
    return { file: path.join(folder, "package.json"), command, agent, mcp: manifest.stodex.mcp, skills: { paths } }
  }))
  return bundles.filter((bundle) => bundle !== undefined)
}
