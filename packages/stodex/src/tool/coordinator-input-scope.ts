import assert from "node:assert/strict"
import path from "node:path"
import { readdir } from "node:fs/promises"

export type VerificationInputScope = { files: readonly string[]; allowed: readonly string[] }

// A declared verification input boundary, not an OS sandbox. Dependencies and
// immutable helpers belong in files; other tasks' outputs belong only in allowed.
export async function scopedVerificationInputs(root: string, scope: VerificationInputScope) {
  for (const [name, values] of Object.entries(scope)) {
    assert.ok(["files", "allowed"].includes(name) && Array.isArray(values) && values.length)
    assert.equal(new Set(values).size, values.length, "Duplicate verification scope path")
    assert.ok(values.every(file => typeof file === "string" && file.length && !file.includes("\\") && !path.isAbsolute(file) && !(name === "files" && file.endsWith("/")) && !file.replace(/\/$/, "").split("/").some(part => [".", "..", ""].includes(part)) && ![".checks", ".git", "node_modules"].includes(file.split("/")[0]!)), "Scope paths must be canonical relative files")
  }
  assert.ok(scope.files.length && scope.allowed.length)
  assert.ok(scope.files.every(file => scope.allowed.some(input => input === file || input.endsWith("/") && file.startsWith(input))), "Required scope file is not declared")
  const found = await collect(root, "", new Set(scope.allowed), new Set(scope.files))
  assert.deepEqual(found.map(entry => entry.file.replaceAll("\\", "/")).sort(), [...scope.files].sort(), "Verification scope is missing required inputs")
  return found.sort((a, b) => a.file.localeCompare(b.file))
}

async function collect(root: string, relative: string, allowed: Set<string>, selected: Set<string>): Promise<Array<{ file: string; sha256: string }>> {
  const groups = await Promise.all((await readdir(path.join(root, relative), { withFileTypes: true })).map(async entry => {
    if (!relative && ["node_modules", ".git", ".checks"].includes(entry.name)) return []
    const file = path.join(relative, entry.name)
    const portable = file.replaceAll("\\", "/")
    assert.ok(!entry.isSymbolicLink(), `Verification input must not be a link: ${file}`)
    if (entry.isDirectory()) {
      assert.ok([...allowed].some(input => input.startsWith(portable + "/") || input.endsWith("/") && (portable + "/").startsWith(input)), `Undeclared verification directory: ${file}`)
      return collect(root, file, allowed, selected)
    }
    assert.ok(entry.isFile() && [...allowed].some(input => input === portable || input.endsWith("/") && portable.startsWith(input)), `Undeclared verification input: ${file}`)
    if (!selected.has(portable)) return []
    return [{ file, sha256: new Bun.CryptoHasher("sha256").update(await Bun.file(path.join(root, file)).arrayBuffer()).digest("hex") }]
  }))
  return groups.flat()
}

export async function readVerificationScope(project: string, name: string): Promise<VerificationInputScope | undefined> {
  const file = Bun.file(path.join(project, "support/verification-scopes.json"))
  if (!(await file.exists())) return undefined
  const scopes = await file.json()
  assert.ok(Object.hasOwn(scopes, name), "Missing declared verification scope")
  const scope = scopes[name]
  assert.ok(scope && Array.isArray(scope.files) && Array.isArray(scope.allowed))
  return scope
}
