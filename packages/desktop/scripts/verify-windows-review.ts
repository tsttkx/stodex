#!/usr/bin/env bun

// Verify a locally built, unsigned review package without installing it, writing
// to the Windows registry, or connecting to the real release repository.
import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { createReadStream } from "node:fs"
import { lstat, mkdir, readdir, readFile } from "node:fs/promises"
import { createRequire } from "node:module"
import { join, resolve } from "node:path"
import { gunzipSync } from "node:zlib"
import { releaseSource } from "../release-source"
import { verifyUpdateBytes, verifyWindowsInstaller, windowsUpdateFile } from "../src/main/windows-update"

if (process.platform !== "win32" || process.arch !== "x64") throw new Error("Windows x64 required")
const [input, folder] = Bun.argv.slice(2)
if (!input || !folder) throw new Error("Usage: bun scripts/verify-windows-review.ts <local-output> <new-evidence-directory>")
const directory = resolve(input)
const root = resolve(folder)
await mkdir(root)
const unpacked = join(directory, "win-unpacked")
const resources = join(unpacked, "resources")
const source = releaseSource("prod")
const feed = Bun.YAML.parse(await readFile(join(resources, "app-update.yml"), "utf8"))
const release = Bun.YAML.parse(await readFile(join(directory, "latest.yml"), "utf8"))
assert(feed && typeof feed === "object" && release && typeof release === "object")
for (const [key, value] of Object.entries(source)) assert.equal(Reflect.get(feed, key), value, "Unexpected update " + key)
assert("version" in release && typeof release.version === "string" && /^\d+\.\d+\.\d+$/.test(release.version))
assert("files" in release && Array.isArray(release.files) && release.files.length === 1)
const expected = windowsUpdateFile(release.files)
const installer = join(directory, expected.name)
assert("path" in release && release.path === expected.name, "Unexpected legacy installer path")
assert("sha512" in release && release.sha512 === expected.sha512, "Unexpected legacy checksum")
await verifyUpdateBytes(installer, expected)
const builder = createRequire(require.resolve("electron-builder"))
const packaging = createRequire(builder.resolve("app-builder-lib"))
const maps: { buildBlockMap(input: string, format: "gzip", output: string): Promise<{ sha512: string }> } =
  packaging("app-builder-lib/out/targets/blockmap/blockmap")
// Always pass an independent output file. Without it the builder appends to the installer.
const reference = join(root, "reference.blockmap")
assert.equal((await maps.buildBlockMap(installer, "gzip", reference)).sha512, expected.sha512)
const blockMap = gunzipSync(await readFile(installer + ".blockmap"))
assert(blockMap.equals(gunzipSync(await readFile(reference))), "Differential update blocks do not match the installer")
const archiver: { path7za: string } = packaging("7zip-bin")
const asar: { extractFile(file: string, name: string): Buffer } = packaging("@electron/asar")
const archive = join(resources, "app.asar")
const meta = JSON.parse(asar.extractFile(archive, "package.json").toString("utf8"))
assert.equal(meta.version, release.version)
assert.equal(meta.main, "./out/main/index.js")
const main = asar.extractFile(archive, join("out", "main", "index.js"))
assert.deepEqual(main, await readFile("out/main/index.js"))
assert.match(main.toString("utf8"), /UPDATER_NOTIFY_ONLY = (?:Boolean\(true\)|true)/)
assert.equal(await digest(join(resources, "stodex-cli.exe")), await digest("resources/stodex-cli.exe"))
const product = await run([
  join(process.env.SystemRoot!, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
  "-NoProfile", "-NonInteractive", "-Command",
  "$ErrorActionPreference='Stop';$env:PSModulePath=$PSHOME+'\\Modules';" +
    "$results=foreach ($path in @($env:CHECK_INSTALLER, $env:CHECK_CLIENT, $env:CHECK_CLI)) {" +
    "$version=[System.Diagnostics.FileVersionInfo]::GetVersionInfo($path);" +
    "[PSCustomObject]@{product=$version.ProductName;version=$version.ProductVersion;signature=(Get-AuthenticodeSignature -LiteralPath $path).Status.ToString()}};" +
    "$results | ConvertTo-Json -Compress",
], { CHECK_INSTALLER: installer, CHECK_CLIENT: join(unpacked, "Stodex.exe"), CHECK_CLI: join(resources, "stodex-cli.exe") })
const details = JSON.parse(product)
assert.equal(details.length, 3)
for (const item of details) assert.equal(item.signature, "NotSigned")
assert.equal(details[0].product, "Stodex")
assert.equal(details[0].version, release.version)
assert.equal(details[1].product, "Stodex")
assert.equal(details[1].version.replace(/^(\d+\.\d+\.\d+)\.0$/, "$1"), release.version)
await assert.rejects(verifyWindowsInstaller(installer, "Stodex", "Stodex", release.version), /签名/)

const extracted = join(root, "extracted")
const output = await run([archiver.path7za, "x", "-t7z", "-y", "-o" + extracted, installer])
await Bun.write(join(root, "extraction.log"), output)
const files = await inventory(unpacked)
assert.deepEqual(await inventory(extracted), files, "Installer content differs from the unpacked release")
assert.equal((await run([join(extracted, "resources", "stodex-cli.exe"), "--version"])).trim(), release.version)
await Bun.write(join(root, "files.json"), JSON.stringify(files, null, 2))
const report = {
  version: release.version, installer, sha256: await digest(installer), sha512: expected.sha512,
  size: expected.size, source, details, verifiedFiles: files.length, signatureRejected: true,
  verifiedBlocks: JSON.parse(blockMap.toString("utf8")).files[0].sizes.length,
}
await Bun.write(join(root, "package-report.json"), JSON.stringify(report, null, 2))
console.log(JSON.stringify(report, null, 2))

const feedTest = join(root, "feed")
await mkdir(feedTest)
await Bun.write(join(feedTest, "input.json"), JSON.stringify({
  source, version: release.version, directory, filename: expected.name, sha512: expected.sha512,
}))
await run([require("electron"), "--user-data-dir=" + join(feedTest, "profile"), resolve("e2e/fixtures/release-download.cjs")], {
  STODEX_UPDATE_TEST_ROOT: feedTest, GH_TOKEN: "", GITHUB_TOKEN: "",
})
const result = await Bun.file(join(feedTest, "result.json")).json()
await verifyUpdateBytes(result.file, expected)
assert.equal(await digest(result.file), report.sha256)
console.log("Local Releases transport verified. No installer launched.")

async function run(cmd: string[], env: Record<string, string> = {}) {
  const environment = { ...process.env, ...env }
  delete environment.ELECTRON_RUN_AS_NODE
  const child = Bun.spawn(cmd, {
    env: environment, windowsHide: true, stdout: "pipe", stderr: "pipe", timeout: 180_000,
  })
  const [code, text, errors] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()])
  if (code) throw new Error(cmd[0] + " exited with " + code + " " + errors.slice(-500) + " " + text.slice(-500))
  return text
}

async function inventory(dir: string) {
  const files = []
  for (const name of (await readdir(dir, { recursive: true })).sort()) {
    const file = join(dir, name)
    const info = await lstat(file)
    if (info.isDirectory()) continue
    assert(info.isFile() && info.nlink === 1)
    files.push({ name: name.replaceAll("\\", "/"), bytes: info.size, sha256: await digest(file) })
  }
  return files
}

async function digest(file: string) {
  const hash = createHash("sha256")
  for await (const bytes of createReadStream(file)) hash.update(bytes)
  return hash.digest("hex")
}
