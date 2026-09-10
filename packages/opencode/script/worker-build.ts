import { realpathSync, statSync } from "node:fs"
import path from "node:path"
import type { WorkerCacheFile, WorkerCacheManifest } from "../src/cli/tui/worker-cache"

export async function buildWorkerCache(input: {
  entry: string
  workers?: string[]
  outdir: string
  tsconfig?: string
  dependencies?: string[]
  assets?: { source: string; target: string }[]
}) {
  const files = new Map<string, WorkerCacheFile>()
  const record = (file: string) => {
    const resolved = realpathSync(file)
    const current = statSync(resolved)
    files.set(resolved, {
      path: path.relative(input.outdir, resolved),
      size: current.size,
      mtimeMs: current.mtimeMs,
      ctimeMs: current.ctimeMs,
    })
  }
  for (const file of input.dependencies ?? []) record(file)
  for (const asset of input.assets ?? []) record(asset.source)
  const started = Date.now()
  const result = await Bun.build({
    entrypoints: [input.entry, ...(input.workers ?? [])],
    naming: { entry: "[name].[ext]" },
    outdir: input.outdir,
    tsconfig: input.tsconfig,
    target: "bun",
    format: "esm",
    minify: true,
    splitting: false,
    metafile: true,
    conditions: ["browser"],
    external: ["node-gyp"],
    sourcemap: "none",
  })
  if (!result.success) throw new AggregateError(result.logs, "Worker build failed")
  if (!result.metafile) throw new Error("Worker build did not produce dependency metadata")
  for (const file of Object.keys(result.metafile.inputs)) {
    // Bun can prefix cross-drive Windows inputs with ../ segments in its metafile.
    record(path.resolve(process.platform === "win32" ? file.replace(/^(?:\.\.\/)+(?=[A-Za-z]:\/)/, "") : file))
  }
  // A source edit during compilation must never be accepted as part of the build.
  if ([...files.values()].some((file) => file.mtimeMs > started || file.ctimeMs > started)) {
    throw new Error("Worker inputs changed during the build; run build:worker again")
  }
  for (const asset of input.assets ?? []) {
    const target = path.resolve(input.outdir, asset.target)
    await Bun.write(target, Bun.file(asset.source))
    record(target)
  }
  for (const output of result.outputs) record(output.path)
  const entry = result.outputs.find(
    (output) =>
      output.kind === "entry-point" &&
      path.basename(output.path) === `${path.basename(input.entry, path.extname(input.entry))}.js`,
  )
  if (!entry) throw new Error("Worker build did not produce an entry point")
  const manifest: WorkerCacheManifest = {
    version: 1,
    bun: Bun.version,
    platform: process.platform,
    arch: process.arch,
    entry: path.relative(input.outdir, entry.path),
    files: [...files.values()],
  }
  await Bun.write(path.join(input.outdir, "cache.json"), JSON.stringify(manifest))
  return manifest
}

if (import.meta.main) {
  const root = path.resolve(import.meta.dir, "../../..")
  const dependencies = (
    await Promise.all(
      ["*", "console/*", "stats/*", "sdk/js"].flatMap((directory) =>
        ["package.json", "tsconfig.json", "bunfig.toml"].map((file) =>
          Array.fromAsync(
            new Bun.Glob(`${directory}/${file}`).scan({
              cwd: path.join(root, "packages"),
              absolute: true,
              onlyFiles: true,
            }),
          ),
        ),
      ),
    )
  ).flat()
  const manifest = await buildWorkerCache({
    entry: path.join(root, "packages/opencode/src/cli/tui/worker.ts"),
    workers: [path.join(root, "packages/workflow-engine/src/engine/script-worker.ts")],
    outdir: path.join(root, "packages/opencode/dist/worker"),
    tsconfig: path.join(root, "packages/opencode/tsconfig.json"),
    dependencies: [
      path.join(root, "bun.lock"),
      path.join(root, "package.json"),
      path.join(root, "bunfig.toml"),
      import.meta.path,
      ...dependencies,
    ],
    assets: [
      {
        source: path.join(root, "packages/core/data/models-dev.json"),
        target: "../data/models-dev.json",
      },
    ],
  })
  console.log(`Built worker cache (${manifest.files.length} verified files).`)
}
