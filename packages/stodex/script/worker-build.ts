import { realpathSync, statSync } from "node:fs"
import type { Stats } from "node:fs"
import { randomUUID } from "node:crypto"
import path from "node:path"
import { fileURLToPath } from "node:url"
import type { WorkerCacheFile, WorkerCacheManifest } from "../src/cli/tui/worker-cache"
import { stableWorkerInputDigest } from "../src/cli/tui/worker-cache"

export async function buildWorkerCache(input: {
  entry: string
  workers?: string[]
  outdir: string
  tsconfig?: string
  dependencies?: string[]
  assets?: { source: string; target: string }[]
  executable?: boolean
  define?: Record<string, string>
  external?: string[]
  splitting?: boolean
  minify?: Bun.BuildConfig["minify"]
}) {
  // Windows cannot replace an executable while another Session owns it.
  // Publish each native build through the manifest only after it is complete.
  const outdir = input.executable ? path.join(input.outdir, `build-${randomUUID()}`) : input.outdir
  const files = new Map<string, { current: Stats; role: "input" | "output" }>()
  const record = (file: string, role: "input" | "output") => {
    const resolved = realpathSync(file)
    const current = statSync(resolved)
    if (!current.isFile()) throw new Error(`Worker build input or output is not a regular file: ${file}`)
    files.set(resolved, { current, role })
  }
  // This helper now participates in the build even if the bundle itself does not import it.
  record(fileURLToPath(new URL("../src/cli/tui/worker-cache.ts", import.meta.url)), "input")
  for (const file of input.dependencies ?? []) record(file, "input")
  for (const asset of input.assets ?? []) record(asset.source, "input")
  // Filesystem timestamps include fractional milliseconds; rounding down can reject inputs written before the build.
  const started = performance.timeOrigin + performance.now()
  const result = await Bun.build({
    entrypoints: [input.entry, ...(input.workers ?? [])],
    naming: { entry: "[name].[ext]" },
    outdir,
    tsconfig: input.tsconfig,
    target: "bun",
    format: "esm",
    minify: input.minify ?? true,
    splitting: input.splitting ?? Boolean(input.executable),
    ...(input.executable ? {
      // The pinned platform-node patch imports ws's constructor directly;
      // Bun 1.3.14 bytecode cannot initialize its namespace re-export binding.
      bytecode: true,
      compile: {
        execArgv: process.platform === "win32" ? ["--smol"] : [],
        outfile: path.join(outdir, path.basename(input.entry, path.extname(input.entry)) + (process.platform === "win32" ? ".exe" : "")),
        autoloadBunfig: false,
        autoloadDotenv: true,
        autoloadTsconfig: true,
        autoloadPackageJson: true,
      },
    } : {}),
    define: input.define,
    metafile: true,
    conditions: ["browser"],
    external: input.external ?? ["node-gyp"],
    sourcemap: "none",
  })
  if (!result.success) throw new AggregateError(result.logs, "Worker build failed")
  if (!result.metafile) throw new Error("Worker build did not produce dependency metadata")
  for (const file of Object.keys(result.metafile.inputs)) {
    // Bun can prefix cross-drive Windows inputs with ../ segments in its metafile.
    record(path.resolve(process.platform === "win32" ? file.replace(/^(?:\.\.\/)+(?=[A-Za-z]:\/)/, "") : file), "input")
  }
  // A source edit during compilation must never be accepted as part of the build.
  if ([...files.values()].some(({ current }) => current.mtimeMs > started || current.ctimeMs > started)) {
    throw new Error("Worker inputs changed during the build; run build:worker again")
  }
  for (const asset of input.assets ?? []) {
    const target = path.resolve(input.outdir, asset.target)
    await Bun.write(target, Bun.file(asset.source))
    record(target, "output")
  }
  for (const output of result.outputs) record(output.path, "output")
  const entry = result.outputs.find(
    (output) =>
      output.kind === "entry-point" &&
      path.basename(output.path) === `${path.basename(input.entry, path.extname(input.entry))}${input.executable ? process.platform === "win32" ? ".exe" : "" : ".js"}`,
  )
  if (!entry) throw new Error("Worker build did not produce an entry point")
  const records: WorkerCacheFile[] = []
  const allFiles = [...files]
  for (let start = 0; start < allFiles.length; start += 32) {
    records.push(...await Promise.all(allFiles.slice(start, start + 32).map(async ([file, { current, role }]) => {
      const stamp = { path: path.relative(input.outdir, file), size: current.size, mode: current.mode,
        mtimeMs: current.mtimeMs, ctimeMs: current.ctimeMs, role }
      if (role === "output") return stamp
      const sha256 = await stableWorkerInputDigest(file, current)
      if (sha256 === undefined) throw new Error(`Worker input changed while recording its content: ${file}`)
      return { ...stamp, sha256 }
    })))
  }
  const manifest: WorkerCacheManifest = {
    version: 2,
    bun: Bun.version,
    platform: process.platform,
    arch: process.arch,
    entry: path.relative(input.outdir, entry.path),
    files: records,
  }
  await Bun.write(path.join(input.outdir, "cache.json"), JSON.stringify(manifest))
  return manifest
}

if (import.meta.main) {
  const root = path.resolve(import.meta.dir, "../../..")
  const dependencies = (
    await Promise.all(
      ["*", "console/*", "stats/*", "sdk/js", "tui/src-ccb/_packages/*", "tui/src-ccb/_packages/@ant/*"].flatMap((directory) =>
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
    entry: path.join(root, "packages/stodex/src/cli/tui/worker.ts"),
    workers: [
      path.join(root, "packages/workflow-engine/src/engine/script-worker.ts"),
      path.join(root, "packages/codemode/src/interpreter/program-worker.ts"),
    ],
    outdir: path.join(root, "packages/stodex/dist/worker"),
    tsconfig: path.join(root, "packages/stodex/tsconfig.json"),
    define: { STODEX_SOURCE_CLI: JSON.stringify(path.join(root, "packages/stodex/src/cli.ts")) },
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
  const host = await buildWorkerCache({
    entry: path.join(root, "packages/stodex/src/cli/session-host-entry.ts"),
    workers: [
      path.join(root, "packages/workflow-engine/src/engine/script-worker.ts"),
      path.join(root, "packages/codemode/src/interpreter/program-worker.ts"),
    ],
    outdir: path.join(root, "packages/stodex/dist/session-host"),
    tsconfig: path.join(root, "packages/stodex/tsconfig.json"),
    dependencies: [path.join(root, "bun.lock"), path.join(root, "package.json"), path.join(root, "bunfig.toml"), path.join(root, "packages/core/data/models-dev.json"), import.meta.path, ...dependencies],
    executable: true,
    define: {
      STODEX_SOURCE_CLI: JSON.stringify(path.join(root, "packages/stodex/src/cli.ts")),
      STODEX_SCRIPT_WORKER_PATH: JSON.stringify("./script-worker.ts"),
      STODEX_CODEMODE_WORKER_PATH: JSON.stringify("./program-worker.ts"),
      STODEX_MODELS_DEV: await Bun.file(path.join(root, "packages/core/data/models-dev.json")).text(),
    },
  })
  console.log(`Built Session host cache (${host.files.length} verified files).`)
  const tui = await buildWorkerCache({
    entry: path.join(root, "packages/tui/src-ink/index.tsx"),
    outdir: path.join(root, "packages/tui/dist/ink"),
    splitting: true,
    minify: { syntax: true, whitespace: true, identifiers: false },
    external: [
      "node-gyp", "react", "react/*", "effect", "effect/*",
      "@stodex-ai/core", "@stodex-ai/core/*", "@stodex-ai/schema", "@stodex-ai/schema/*",
      "@stodex-ai/sdk", "@stodex-ai/sdk/*",
    ],
    define: {
      "process.env.USER_TYPE": JSON.stringify("external"),
      "process.env.NODE_ENV": JSON.stringify("production"),
      "process.env.CLAUDE_CODE_VERIFY_PLAN": JSON.stringify("false"),
    },
    dependencies: [path.join(root, "bun.lock"), path.join(root, "package.json"), path.join(root, "bunfig.toml"), import.meta.path, ...dependencies],
  })
  console.log(`Built Ink UI cache (${tui.files.length} verified files).`)
}
