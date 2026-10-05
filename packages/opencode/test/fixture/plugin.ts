import { mkdir } from "fs/promises"
import path from "path"

export async function markPluginDependenciesReady(dir: string) {
  await mkdir(path.join(dir, "node_modules"), { recursive: true })
  const file = Bun.file(path.join(dir, "package.json"))
  const existing = await file.exists() ? await file.json() : {}
  const manifest = { ...existing, dependencies: { ...existing.dependencies, "@opencode-ai/plugin": "0.0.0" } }
  await Bun.write(file, JSON.stringify(manifest))
  await Bun.write(
    path.join(dir, "package-lock.json"),
    JSON.stringify({ packages: { "": manifest } }),
  )
}
