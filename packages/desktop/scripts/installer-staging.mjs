// Called by makensis before compiling electron-builder's installation section.
// The payload is final here, including the elevation helper added after afterPack.
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { createReadStream } from "node:fs"
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises"
import { createRequire } from "node:module"
import { isAbsolute, join, relative } from "node:path"

const [archive] = process.argv.slice(2)
assert(archive && isAbsolute(archive) && archive.endsWith(".7z"))
const builder = createRequire(import.meta.resolve("electron-builder"))
const packaging = createRequire(builder.resolve("app-builder-lib"))
const output = archive + ".staging"
await mkdir(output, { recursive: true })
const work = await mkdtemp(join(output, "verify-"))
try {
  execFileSync(packaging("7zip-bin").path7za, ["x", "-y", "-o" + work, archive], { windowsHide: true })
  const checks = []
  for (const entry of await readdir(work, { recursive: true, withFileTypes: true })) {
    if (entry.isDirectory()) continue
    const file = join(entry.parentPath, entry.name)
    const name = relative(work, file)
    assert(entry.isFile() && !/["$\r\n]/.test(name) && !name.startsWith(".."))
    const hash = createHash("sha256")
    for await (const chunk of createReadStream(file, { highWaterMark: 1024 * 1024 })) hash.update(chunk)
    checks.push('!insertmacro stodexCheckFile "' + name + '" "' + hash.digest("hex") + '"')
  }
  assert(checks.length > 0)
  await writeFile(join(output, "files.nsh"), checks.sort().join("\n") + "\n")
} finally {
  await rm(work, { recursive: true, force: true, maxRetries: 3 })
}

// Keep the stock UAC, app shutdown, uninstaller signing, cache, registry and
// shortcut handling. Stop the build if a template update changes the hooks.
const section = await readFile(builder.resolve("app-builder-lib/templates/nsis/installSection.nsh"), "utf8")
const before = "!insertmacro uninstallOldVersion SHELL_CONTEXT"
const install = "!insertmacro installApplicationFiles"
assert.equal(section.split(before).length, 2)
assert.equal(section.split(install).length, 2)
assert(section.indexOf(before) < section.indexOf(install))
await writeFile(join(output, "installSection.nsh"), section.replace(before, "!insertmacro stodexStagePackage\n" + before))
await writeFile(
  join(output, "extractAppPackage.nsh"),
  "!macro extractEmbeddedAppPackage\n  !insertmacro stodexCommitPackage\n!macroend\n",
)
