import { execFile } from "node:child_process"
import { createHash, randomUUID } from "node:crypto"
import { lstat, mkdir, readFile, readdir, realpath, rename, rm, unlink, writeFile } from "node:fs/promises"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { promisify } from "node:util"
import { Schema } from "effect"
import { MarketDefinition, sources } from "@stodex-ai/core/plugin/market-source"
import { Flock } from "@stodex-ai/core/util/flock"

const run = promisify(execFile)
const decode = Schema.decodeUnknownSync(Schema.fromJsonString(MarketDefinition))
const customID = /^custom-[a-f0-9]{20}$/
const missing = (e: unknown) => !!e && typeof e === "object" && "code" in e && e.code === "ENOENT"
const sourceFolder = (data: string) => path.join(data, "marketplace", "sources")
const localPath = (s: string) => path.isAbsolute(s) && !/^[/\\]{2}/.test(s)
const removed = new Map<string, Promise<void>>()

async function cleanIndex(cache: string, id: string) {
  const root = path.join(cache, "plugin-markets")
  await Promise.all(["", "reviewed-v1"].map(dir => rm(path.join(root, dir, id + ".json"), { force: true })))
  // Only these bare clones were created by the former marketplace fetcher.
  const bare = path.join(root, id + ".git")
  if (!(await lstat(bare).catch(() => undefined))?.isDirectory()) return
  const actual = await realpath(bare)
  if (path.relative(await realpath(root), actual) !== id + ".git") return
  if ((await readFile(path.join(actual, "config"), "utf8").catch(() => "")).match(/^\s*bare\s*=\s*true\s*$/m))
    await Flock.withLock("market-fetch:" + actual, () => rm(actual, { recursive: true, force: true }))
}

export async function customSources(data: string, cache: string) {
  const dir = sourceFolder(data)
  const key = path.join(cache, "plugin-markets")
  if (!removed.has(key)) {
    removed.set(key, Promise.all(["zcode", "claude", "openai", "community",
      ...["anthropics/claude-plugins-official", "openai/plugins", "zai-org/zcode-plugins"].map(repo =>
        "github-" + createHash("sha256").update(repo).digest("hex").slice(0, 20)),
    ].map(id => cleanIndex(cache, id))).then(() => {}).catch(e => { removed.delete(key); throw e }))
  }
  await removed.get(key)
  const files = await readdir(dir).catch(e => { if (missing(e)) return []; throw e })
  const rows = await Promise.all(files.filter(f => /^custom-[a-f0-9]{20}\.json$/.test(f)).map(async f => {
    const file = path.join(dir, f)
    return Flock.withLock("market-source:" + file, async () => {
      const record = await readFile(file, "utf8").catch(e => { if (missing(e)) return; throw e })
      if (record === undefined) return
      const row = decode(record)
      if (row.id !== f.slice(0, -5)) throw new Error("Invalid marketplace record")
      if (row.kind === "local" && localPath(row.location)) return row
      await cleanIndex(cache, row.id)
      await unlink(file)
    })
  }))
  return rows.filter(row => row !== undefined).sort((a, b) => a.title.localeCompare(b.title))
}

export async function identifySource(value: string): Promise<MarketDefinition> {
  const input = value.trim()
  const location = input.startsWith("file:") ? fileURLToPath(input) : input
  if (!localPath(location) || /[\x00-\x1f]/.test(location)) throw new Error("Only local Stodex marketplace files or directories are accepted")
  const canonical = await realpath(location)
  if (!localPath(canonical)) throw new Error("Select a local marketplace")
  return { kind: "local", location: canonical, title: path.basename(canonical),
    id: "custom-" + createHash("sha256").update(process.platform === "win32" ? canonical.toLowerCase() : canonical).digest("hex").slice(0, 20) }
}

export async function saveSource(data: string, source: MarketDefinition) {
  if (source.kind !== "local" || !customID.test(source.id) || !localPath(source.location)) throw new Error("Invalid local marketplace")
  const dir = sourceFolder(data)
  await mkdir(dir, { recursive: true })
  const file = path.join(dir, source.id + ".json")
  await Flock.withLock("market-source:" + file, async () => {
    const temp = file + "." + randomUUID()
    try {
      await writeFile(temp, JSON.stringify(source), { flag: "wx" })
      await rename(temp, file)
    } finally { await rm(temp, { force: true }) }
  })
}

export async function forgetSource(data: string, id: string) {
  if (!customID.test(id)) throw new Error("Only local marketplaces may be removed")
  const file = path.join(sourceFolder(data), id + ".json")
  await Flock.withLock("market-source:" + file, () => rm(file, { force: true }))
}

export async function boundedFile(root: string, name: string, limit: number) {
  const dest = await realpath(path.resolve(root, name))
  const relative = path.relative(root, dest)
  if (relative === ".." || relative.startsWith(".." + path.sep) || path.isAbsolute(relative))
    throw new Error("File lies outside the marketplace")
  const stat = await lstat(dest)
  if (!stat.isFile() || stat.size > limit) throw new Error("Invalid marketplace file or size")
  return readFile(dest)
}

export async function localIndex(source: MarketDefinition) {
  if (source.kind !== "local" || !localPath(source.location)) throw new Error("Select a local Stodex marketplace")
  const stat = await lstat(source.location)
  const file = stat.isDirectory() ? path.join(source.location, "marketplace.json") : source.location
  if (path.basename(file) !== "marketplace.json") throw new Error("Select marketplace.json or its directory")
  const root = path.dirname(file)
  return { root, document: JSON.parse((await boundedFile(root, "marketplace.json", 5_000_000)).toString("utf8")) as unknown }
}

export async function publicGitRevision() {
  const { stdout } = await run("git", ["ls-remote", "--exit-code", "--", "https://github.com/" + sources.stodex.repo + ".git", "refs/heads/main"],
    { windowsHide: true, timeout: 20_000, maxBuffer: 4000, env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } })
  const revision = stdout.split("\t")[0]
  if (!/^[a-f0-9]{40}$/.test(revision)) throw new Error("Could not resolve the Stodex catalog revision")
  return revision
}
