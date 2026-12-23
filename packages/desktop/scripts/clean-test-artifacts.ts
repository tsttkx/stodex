import path from "node:path"
import { lstat, readdir, realpath, rm } from "node:fs/promises"

/** Dry run by default. Only generated Playwright profiles are removable; evidence is retained. */
export async function oldTestProfiles(root: string, now = Date.now()) {
  const base = await realpath(root)
  const found: string[] = []
  const walk = async (folder: string, depth: number): Promise<void> => {
    if (depth > 6) return
    for (const entry of await readdir(folder, { withFileTypes: true })) {
      if (entry.isSymbolicLink() || !entry.isDirectory()) continue
      const target = path.join(folder, entry.name)
      if (entry.name === "profile") {
        const stat = await lstat(target)
        if (stat.mtimeMs < now - 7 * 86400_000 && await lstat(path.join(target, "desktop")).then(value => value.isDirectory(), () => false)) found.push(target)
        continue
      }
      await walk(target, depth + 1)
    }
  }
  await walk(base, 0)
  return found
}
if (import.meta.main) {
  const root = path.resolve(import.meta.dir, "../../test-results")
  const paths = await oldTestProfiles(root)
  console.log(JSON.stringify({ action: Bun.argv.includes("--apply") ? "remove" : "preview", olderThanDays: 7, paths }, null, 2))
  if (Bun.argv.includes("--apply")) for (const file of paths) {
    const resolved = await realpath(file)
    const relative = path.relative(await realpath(root), resolved)
    if (!relative || relative.startsWith("..") || path.isAbsolute(relative) || path.relative(resolved, file)) throw new Error("Unsafe cleanup path")
    await rm(resolved, { recursive: true })
  }
}
