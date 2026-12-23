#!/usr/bin/env bun

import { $ } from "bun"
import path from "path"

const dir = process.env.LATEST_YML_DIR!
if (!dir) throw new Error("LATEST_YML_DIR is required")

const repo = process.env.GH_REPO
if (!repo) throw new Error("GH_REPO is required")

const version = process.env.STODEX_VERSION
if (!version) throw new Error("STODEX_VERSION is required")

type FileEntry = {
  url: string
  sha512: string
  size: number
  blockMapSize?: number
}

type LatestYml = {
  version: string
  files: FileEntry[]
  releaseDate: string
}

function parse(content: string): LatestYml {
  const value: unknown = Bun.YAML.parse(content)
  if (!value || typeof value !== "object" || !("version" in value) || typeof value.version !== "string" ||
      !("releaseDate" in value) || typeof value.releaseDate !== "string" || !Number.isFinite(Date.parse(value.releaseDate)) ||
      !("files" in value) || !Array.isArray(value.files) || !value.files.length) throw new Error("Invalid updater manifest")
  const files = value.files.map((file: unknown): FileEntry => {
    if (!file || typeof file !== "object" || !("url" in file) || typeof file.url !== "string" ||
        !/^[a-zA-Z0-9][\w.+-]*$/.test(file.url) ||
        !("sha512" in file) || typeof file.sha512 !== "string" || !/^[A-Za-z0-9+/]{86}==$/.test(file.sha512) ||
        !("size" in file) || typeof file.size !== "number" || !Number.isSafeInteger(file.size) || file.size <= 0)
      throw new Error("Invalid updater asset")
    const blockMapSize = "blockMapSize" in file ? file.blockMapSize : undefined
    if (blockMapSize !== undefined && (typeof blockMapSize !== "number" || !Number.isSafeInteger(blockMapSize) || blockMapSize <= 0))
      throw new Error("Invalid block map size")
    return { url: file.url, size: file.size, sha512: file.sha512, blockMapSize }
  })
  return { version: value.version, releaseDate: new Date(value.releaseDate).toISOString(), files }
}

function serialize(data: LatestYml) {
  if (new Set(data.files.map(item => item.url)).size !== data.files.length) throw new Error("Duplicate updater asset")
  const lines = [`version: ${data.version}`, "files:"]
  for (const file of data.files) {
    lines.push(`  - url: ${file.url}`)
    lines.push(`    sha512: ${file.sha512}`)
    lines.push(`    size: ${file.size}`)
    if (file.blockMapSize) lines.push(`    blockMapSize: ${file.blockMapSize}`)
  }
  lines.push(`releaseDate: '${data.releaseDate}'`)
  return lines.join("\n") + "\n"
}

async function read(subdir: string, filename: string): Promise<LatestYml | undefined> {
  const file = Bun.file(path.join(dir, subdir, filename))
  if (!(await file.exists())) return undefined
  const manifest = parse(await file.text())
  if (manifest.version !== version) {
    throw new Error(`latest.yml version mismatch: expected ${version}, got ${manifest.version}`)
  }
  if (filename === "latest.yml") {
    const arch = subdir.startsWith("latest-yml-aarch64") ? "arm64" : "x64"
    if (manifest.files.length !== 1 || manifest.files[0].url !== "stodex-desktop-win-" + arch + ".exe")
      throw new Error("Unexpected Windows installer in " + subdir)
  }
  return manifest
}

const output: Record<string, string> = {}

// Windows: merge arm64 + x64 into single file
const winX64 = await read("latest-yml-x86_64-pc-windows-msvc", "latest.yml")
const winArm64 = await read("latest-yml-aarch64-pc-windows-msvc", "latest.yml")
if (winX64 || winArm64) {
  const base = winArm64 ?? winX64!
  output["latest.yml"] = serialize({
    version: base.version,
    files: [...(winArm64?.files ?? []), ...(winX64?.files ?? [])],
    releaseDate: base.releaseDate,
  })
}

// Linux x64: pass through
const linuxX64 = await read("latest-yml-x86_64-unknown-linux-gnu", "latest-linux.yml")
if (linuxX64) output["latest-linux.yml"] = serialize(linuxX64)

// Linux arm64: pass through
const linuxArm64 = await read("latest-yml-aarch64-unknown-linux-gnu", "latest-linux-arm64.yml")
if (linuxArm64) output["latest-linux-arm64.yml"] = serialize(linuxArm64)

// macOS: merge arm64 + x64 into single file
const macX64 = await read("latest-yml-x86_64-apple-darwin", "latest-mac.yml")
const macArm64 = await read("latest-yml-aarch64-apple-darwin", "latest-mac.yml")
if (macX64 || macArm64) {
  const base = macArm64 ?? macX64!
  output["latest-mac.yml"] = serialize({
    version: base.version,
    files: [...(macArm64?.files ?? []), ...(macX64?.files ?? [])],
    releaseDate: base.releaseDate,
  })
}

// Upload to release
const tag = `v${version}`
const tmp = process.env.RUNNER_TEMP ?? "/tmp"

for (const [filename, content] of Object.entries(output)) {
  const filepath = path.join(tmp, filename)
  await Bun.write(filepath, content)
  await $`gh release upload ${tag} ${filepath} --clobber --repo ${repo}`
  console.log(`uploaded ${filename}`)
}

console.log("finalized latest yml files")
