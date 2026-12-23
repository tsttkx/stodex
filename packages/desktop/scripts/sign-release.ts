#!/usr/bin/env bun

import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { createPrivateKey, sign } from "node:crypto"
import { lstat, rename, writeFile } from "node:fs/promises"
import { basename, dirname, join, resolve } from "node:path"
import { verifyUpdateBytes, windowsReleaseFile } from "../src/main/windows-update"
import { releaseSignatureData, verifyReleaseSignature } from "../update-signature"

assert(process.platform === "win32" && process.env.SystemRoot && process.env.LOCALAPPDATA)
const input = process.argv[2]
assert(input && basename(input) === "latest.yml", "Usage: bun scripts/sign-release.ts <path/to/latest.yml>")
const path = resolve(input)
assert((await lstat(path)).isFile(), "Expected a regular release manifest")
const text = await Bun.file(path).text()
const info = Bun.YAML.parse(text)
assert(info && typeof info === "object" && "files" in info && Array.isArray(info.files) && info.files.length === 1)
assert("version" in info && typeof info.version === "string" && !("tag" in info))
const file = windowsReleaseFile({ ...info, version: info.version, files: info.files, tag: "v" + info.version })
assert("path" in info && info.path === file.name && "sha512" in info && info.sha512 === file.sha512)
await verifyUpdateBytes(join(dirname(path), file.name), file)
if ("stodexSignature" in info) {
  verifyReleaseSignature({ version: info.version, stodexSignature: info.stodexSignature }, file)
  console.log("Verified existing update signature", info.version)
  process.exit(0)
}

// Never generate a replacement key when the publisher profile is missing.
const key = join(process.env.LOCALAPPDATA, "StodexRelease", "update-ed25519.dpapi")
assert(await Bun.file(key).exists(), "Missing update signing key. Use the original Windows publisher account.")
const shell = join(process.env.SystemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe")
const command = [
  "$ErrorActionPreference = 'Stop'",
  "Add-Type -AssemblyName System.Security",
  "$data = [IO.File]::ReadAllBytes($env:STODEX_KEY_FILE)",
  "$key = [Security.Cryptography.ProtectedData]::Unprotect($data, $null, 'CurrentUser')",
  "[Console]::OpenStandardOutput().Write($key, 0, $key.Length)",
].join("; ")
const result = spawnSync(shell, ["-NoLogo", "-NonInteractive", "-NoProfile", "-Command", command], {
  env: { ...process.env, STODEX_KEY_FILE: key },
  windowsHide: true,
  timeout: 15_000,
})
assert(result.status === 0, "Cannot decrypt the update signing key under this Windows account.")
const privateKey = createPrivateKey({ key: result.stdout, type: "pkcs8", format: "der" })
result.stdout.fill(0)
const signature = sign(null, releaseSignatureData(info.version, file), privateKey).toString("base64")
verifyReleaseSignature({ version: info.version, stodexSignature: signature }, file)
const pending = path + ".pending"
await writeFile(pending, text.trimEnd() + "\nstodexSignature: " + signature + "\n", { flag: "wx" })
await rename(pending, path)
console.log("Signed and verified update manifest", info.version, file.name)
