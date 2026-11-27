import { createHash } from "node:crypto"
import { lstat, mkdir, mkdtemp, rename, rm, writeFile } from "node:fs/promises"
import path from "node:path"
import { pathToFileURL } from "node:url"
import { Flock } from "@stodex-ai/core/util/flock"
import {
  marketplaceRoot,
  personalPluginFolder,
  readPersonalManifest,
  type PersonalManifest,
} from "@stodex-ai/core/plugin/marketplace"
import { sourceSpec, type Source } from "@stodex-ai/core/plugin/market-source"
import { inspectMarketPlugin } from "./market-sources"
import { MediaModels } from "@/config/media-models"
import { marketServerName } from "./market-adapter"
import type { ConfigMCPV1 } from "@stodex-ai/core/v1/config/mcp"

export async function installMarketBundle(
  data: string,
  cache: string,
  source: Source,
  name: string,
  expected?: string,
) {
  const pkg = await inspectMarketPlugin(cache, source, name, data)
  const info = pkg.preview
  if (!info.installable || !info.revision)
    throw new Error("Stodex cannot install this plugin: " + (info.requires.join(", ") || "no portable declarations"))
  if (expected && info.revision !== expected)
    throw new Error("The publisher changed this plugin. Refresh its details and try again.")
  const origin = sourceSpec(source, name)
  const digest = createHash("sha256")
    .update("native-v2:" + origin + "@" + info.revision)
    .digest("hex")
    .slice(0, 16)
  const id = [
    source.startsWith("custom-") ? "community" : source,
    name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .slice(0, 31)
      .replace(/-$/, ""),
    digest,
  ]
    .filter(Boolean)
    .join("-")
  const folder = personalPluginFolder(data, id)
  const root = marketplaceRoot(data)
  await mkdir(data, { recursive: true })
  for (const dir of [path.dirname(root), root]) {
    await mkdir(dir).catch((e: NodeJS.ErrnoException) => {
      if (e.code !== "EEXIST") throw e
    })
    if (!(await lstat(dir)).isDirectory()) throw new Error("Invalid marketplace storage")
  }
  return Flock.withLock("personal-plugin:" + folder, async () => {
    const existing = await lstat(folder).catch((e: NodeJS.ErrnoException) => {
      if (e.code !== "ENOENT") throw e
    })
    if (existing) {
      if (!existing.isDirectory() || (await readPersonalManifest(folder)).stodex.origin !== origin)
        throw new Error("Plugin storage already belongs to another package")
      return pathToFileURL(folder).href
    }
    const stage = await mkdtemp(path.join(root, ".install-"))
    try {
      const sourceRoot = path.join(folder, "source").replaceAll("\\", "/")
      const names = new Map(pkg.servers.map(([name]) => [name, marketServerName(origin, name)]))
      const mcp: Record<string, ConfigMCPV1.Info> = {}
      const python = process.env.STODEX_PLUGIN_PYTHON || (process.platform === "win32" ? "python" : "python3")
      for (const [name, file] of pkg.servers) {
        mcp[names.get(name)!] = { type: "local", command: [python, "-I", "-B", "-u", path.join(sourceRoot, file)], timeout: 600_000,
          ...(source === "stodex" && name && pkg.entry.name === "video-agent-kit" && { environment: { STODEX_MEDIA_MODELS: MediaModels.file(data) } }) }
      }
      const resources = pkg.declarations.map(row => ({
        ...row, content: row.content.replace(/\{\{server:([\w-]+)\}\}/g, (_match, name: string) => {
          const server = names.get(name)
          if (!server) throw new Error("Unknown MCP server in plugin resource: " + name)
          return server
        }).replaceAll("{{plugin}}", id),
      }))
      for (const resource of resources.filter(row => row.kind === "skill")) {
        const target = path.join(stage, "source", "skills", resource.name)
        await mkdir(target, { recursive: true })
        await writeFile(path.join(target, "SKILL.md"), [
          "---", "name: " + JSON.stringify(id + ":" + resource.name),
          "description: " + JSON.stringify(resource.description), "---", "", resource.content, "",
        ].join("\n"), { flag: "wx" })
      }
      for (let i = 0; i < pkg.files.length; i += 6) {
        const results = await Promise.allSettled(pkg.files.slice(i, i + 6).map(async file => {
          const target = path.join(stage, "source", ...file.path.split("/"))
          await mkdir(path.dirname(target), { recursive: true })
          await writeFile(target, await pkg.read(file), { flag: "wx", mode: 0o644 })
        }))
        for (const r of results) if (r.status === "rejected") throw r.reason
      }
      const manifest: PersonalManifest = {
        name: "stodex-market-" + id,
        displayName: pkg.entry.displayName || name,
        description: info.description || name,
        version: info.version ?? "0.0.0",
        stodex: {
          format: "resources-v1",
          listed: false,
          revision: info.revision!,
          origin,
          resources,
          adapted: 1,
          mcp,
          servers: info.servers,
          unavailable: info.unavailable,
        },
      }
      await writeFile(path.join(stage, "package.json"), JSON.stringify(manifest) + "\n", { flag: "wx" })
      await rename(stage, folder)
    } finally {
      await rm(stage, { force: true, recursive: true })
    }
    return pathToFileURL(folder).href
  })
}
