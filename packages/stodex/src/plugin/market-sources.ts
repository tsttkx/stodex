import { createHash, randomUUID } from "node:crypto"
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises"
import path from "node:path"
import { Schema } from "effect"
import { MarketSubmission, validResourceName } from "@stodex-ai/core/plugin/marketplace"
import { Catalog, type Entry, type Preview, type Source, officialSource, sources } from "@stodex-ai/core/plugin/market-source"
import { boundedFile, customSources, identifySource, localIndex, publicGitRevision, saveSource } from "./market-locations"
import { download, MarketHttpError } from "./market-download"
import { isRecord } from "@/util/record"

const decodeCache = Schema.decodeUnknownSync(Schema.fromJsonString(Catalog))
const current = new Map<string, Promise<typeof Catalog.Type>>()
const feed = sources.stodex
const raw = "https://raw.githubusercontent.com/" + feed.repo + "/"
const revisionPattern = /^[a-f0-9]{40}$/
const pluginID = /^[a-z0-9]+(?:[-_][a-z0-9]+)*$/
const modulePath = /^mcp\/[a-z][a-z0-9_]{0,63}\.py$/
const text = (value: unknown) => typeof value === "string" && value.trim() ? value.trim() : undefined
const executable = Schema.Struct({ ...MarketSubmission.fields, format: Schema.Literal("stodex-plugin-v2"),
  servers: Schema.Record(Schema.String, Schema.String), files: Schema.Record(Schema.String, Schema.String) })

export function readMarketIndex(source: Source, document: unknown, revision?: string): Entry[] {
  if (!isRecord(document) || !Array.isArray(document.plugins)) throw new Error("Invalid Stodex marketplace manifest")
  const entries = new Map<string, Entry>()
  for (const row of document.plugins) {
    if (!isRecord(row) || typeof row.name !== "string" || row.name.length > 64 || !pluginID.test(row.name) ||
      typeof row.source !== "string") continue
    const directory = row.source.replace(/^\.\//, "")
    if (!directory.split("/").every(part => pluginID.test(part))) continue
    if (officialSource(source) && (directory !== "plugins/" + row.name && directory !== "community/" + row.name)) continue
    if (entries.has(row.name)) throw new Error("Duplicate Stodex plugin ID")
    entries.set(row.name, { name: row.name, displayName: text(row.displayName), version: text(row.version),
      description: text(row.description) ?? "", category: text(row.category), publisher: isRecord(row.author) ? text(row.author.name) : undefined,
      directory, ref: revision, repository: officialSource(source) ? feed.repo : undefined,
      icon: officialSource(source) && revision && row.icon === "./" + directory + "/icon.png" ? raw + revision + "/" + directory + "/icon.png" : undefined,
      url: officialSource(source) ? "https://github.com/" + feed.repo + "/tree/" + revision + "/" + directory : "" })
  }
  return [...entries.values()]
}

async function officialIndex() {
  const revision = await download("https://api.github.com/repos/" + feed.repo + "/commits?per_page=1&sha=main", 128_000)
    .then(bytes => {
      const rows: unknown = JSON.parse(bytes.toString("utf8"))
      return Array.isArray(rows) && isRecord(rows[0]) ? text(rows[0].sha) : undefined
    }).catch((e: unknown) => {
      if (e instanceof MarketHttpError && [403, 429].includes(e.status)) return publicGitRevision()
      throw e
    })
  if (!revision || !revisionPattern.test(revision)) throw new Error("Could not resolve the Stodex catalog revision")
  const document: unknown = JSON.parse((await download(raw + revision + "/" + feed.manifest, 5_000_000)).toString("utf8"))
  return readMarketIndex("stodex", document, revision)
}

export async function marketCatalog(cache: string, source: Source, refresh: boolean | "cached" = false, data = cache) {
  const local = (await customSources(data, cache)).find(row => row.id === source)
  if (!officialSource(source) && !local) throw new Error("Marketplace is no longer configured")
  const file = path.join(cache, "plugin-markets", "native-v1", source + ".json")
  const pending = current.get(file)
  if (pending) return pending
  const request = (async (): Promise<typeof Catalog.Type> => {
    const previous = await readFile(file, "utf8").then(decodeCache).catch(() => undefined)
    if (previous?.updatedAt && (refresh === "cached" || !refresh && Date.now() - previous.updatedAt < 3_600_000)) return previous
    try {
      const entries: Entry[] = []
      if (local) {
        const index = await localIndex(local)
        for (const row of readMarketIndex(source, index.document)) {
          const pkg = await readPackage(source, row, index.root).catch(() => undefined)
          if (pkg) entries.push({ ...row, ref: pkg.preview.revision })
        }
      } else entries.push(...await officialIndex())
      const result = { entries, updatedAt: Date.now() }
      await mkdir(path.dirname(file), { recursive: true })
      const temp = file + "." + randomUUID()
      try {
        await writeFile(temp, JSON.stringify(result), { flag: "wx" })
        await rename(temp, file)
      } finally { await rm(temp, { force: true }) }
      return result
    } catch (e) {
      return { entries: previous?.entries ?? [], updatedAt: previous?.updatedAt, error: e instanceof Error ? e.message : String(e), failedAt: Date.now() }
    }
  })().finally(() => current.delete(file))
  current.set(file, request)
  return request
}

export async function registerMarket(data: string, location: string) {
  const def = await identifySource(location)
  const index = await localIndex(def)
  const entries = readMarketIndex(def.id, index.document)
  if (isRecord(index.document) && Array.isArray(index.document.plugins) && index.document.plugins.length &&
    !(await Promise.all(entries.map(row => readPackage(def.id, row, index.root).then(() => true, () => false)))).some(Boolean))
    throw new Error("No local Stodex resource plugins in this marketplace")
  const market = { ...def, title: isRecord(index.document) && text(index.document.name) || def.title }
  await saveSource(data, market)
  return market
}

export async function inspectMarketPlugin(cache: string, source: Source, name: string, data = cache) {
  const catalog = await marketCatalog(cache, source, false, data)
  const entry = catalog.entries.find(row => row.name === name)
  if (!entry) throw new Error(catalog.error ?? "Plugin no longer exists in this marketplace")
  if (officialSource(source)) return readPackage(source, entry)
  const def = (await customSources(data, cache)).find(row => row.id === source)
  if (!def) throw new Error("Marketplace is no longer configured")
  const pkg = await readPackage(source, entry, (await localIndex(def)).root)
  if (entry.ref !== pkg.preview.revision) throw new Error("The local plugin changed. Refresh the marketplace.")
  return pkg
}

async function readPackage(source: Source, entry: Entry, localRoot?: string) {
  const directory = entry.directory
  if (!directory || !directory.split("/").every(part => pluginID.test(part))) throw new Error("Invalid plugin directory")
  if (!localRoot && (!officialSource(source) || entry.repository !== feed.repo || !entry.ref || !revisionPattern.test(entry.ref) ||
    directory !== "plugins/" + entry.name && directory !== "community/" + entry.name)) throw new Error("Invalid Stodex catalog entry")
  const read = (file: string, limit: number) => localRoot
    ? boundedFile(localRoot, directory + "/" + file, limit)
    : download(raw + entry.ref + "/" + directory + "/" + file, limit)
  const bytes = await read("plugin.json", 300_000)
  const doc: unknown = JSON.parse(bytes.toString("utf8").replace(/^\uFEFF/, ""))
  if (!isRecord(doc)) throw new Error("Invalid plugin manifest")
  const bundled = doc.format === "stodex-plugin-v2"
  if (bundled && (localRoot || !officialSource(source) || directory !== "plugins/" + entry.name))
    throw new Error("Bundled MCP servers must come from the official Stodex plugin directory")
  const schema = bundled ? executable : MarketSubmission
  if (Object.keys(doc).some(key => !Object.hasOwn(schema.fields, key))) throw new Error("Unknown field in plugin manifest")
  const plugin = bundled ? Schema.decodeUnknownSync(executable)(doc) : Schema.decodeUnknownSync(MarketSubmission)(doc)
  const resources = plugin.resources
  if (plugin.name !== entry.name || !plugin.description.trim() || !plugin.displayName.trim() ||
    !resources.length || resources.length > 100 || new Set(resources.map(row => row.kind + ":" + row.name.toLowerCase())).size !== resources.length ||
    resources.some(row => !validResourceName(row.name) || !row.content.trim() || !row.description.trim()))
    throw new Error("Invalid Stodex plugin resources")
  const servers = plugin.format === "stodex-plugin-v2" ? Object.entries(plugin.servers) : []
  const files = plugin.format === "stodex-plugin-v2" ? Object.entries(plugin.files).map(([file, sha256]) => ({ path: file, sha256 })) : []
  if (files.length > 32 || files.some(file => !modulePath.test(file.path) || !/^[a-f0-9]{64}$/.test(file.sha256)) ||
    servers.length > 8 || servers.some(([name, file]) => !pluginID.test(name) || name.length > 24 || !files.some(asset => asset.path === file)) ||
    (bundled && !servers.length)) throw new Error("Invalid bundled MCP server or module")
  const preview: Preview = { revision: localRoot ? createHash("sha256").update(bytes).digest("hex") : entry.ref,
    description: plugin.description, version: plugin.version, skills: resources.filter(r => r.kind === "skill").map(r => r.name),
    commands: resources.filter(r => r.kind === "prompt").map(r => r.name), agents: resources.filter(r => r.kind === "agent").map(r => r.name),
    servers: servers.map(([name, file]) => ({ name, transport: "stdio", target: "Python · " + file })),
    requires: [], unavailable: [], installable: true }
  return { entry, preview, declarations: resources, servers, files, read: async (file: { path: string; sha256: string }) => {
    const content = await read(file.path, 1_000_000)
    if (createHash("sha256").update(content).digest("hex") !== file.sha256) throw new Error("Plugin module checksum mismatch: " + file.path)
    return content
  } }
}
