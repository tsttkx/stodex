import path from "node:path"
import { buildWorkerCache } from "./worker-build"

// Build only an isolated benchmark host; never publish the normal application cache.
const label = process.argv[2]
if (!label || !/^[a-z0-9-]+$/.test(label)) throw new Error("Use a lowercase build label")
const root = path.resolve(import.meta.dir, "../../..")
const outdir = path.resolve(process.argv[3] ?? `D:/stodex-tests/review-mechanism-builds/${label}-${Date.now()}`)
for (const file of [
  "coordinator.ts",
  "coordinator-context.ts",
  "coordinator-state.ts",
  "coordinator-reactor.ts",
  "coordinator-dispatcher.ts",
]) {
  await Bun.write(path.join(outdir, "source", file), Bun.file(path.join(root, "packages/opencode/src/tool", file)))
}
for (const role of ["worker", "reviewer", "architect"]) {
  await Bun.write(
    path.join(outdir, "source", `${role}.txt`),
    Bun.file(path.join(root, "packages/opencode/src/agent/prompt", `${role}.txt`)),
  )
}
for (const file of ["context-profile.ts", "llm.ts", "llm/request.ts", "prompt.ts"]) {
  await Bun.write(
    path.join(outdir, "source/session", file),
    Bun.file(path.join(root, "packages/opencode/src/session", file)),
  )
}
await Bun.write(
  path.join(outdir, "source/permission/index.ts"),
  Bun.file(path.join(root, "packages/opencode/src/permission/index.ts")),
)
const manifest = await buildWorkerCache({
  entry: path.join(root, "packages/opencode/src/cli/session-host-entry.ts"),
  workers: [
    path.join(root, "packages/workflow-engine/src/engine/script-worker.ts"),
    path.join(root, "packages/codemode/src/interpreter/program-worker.ts"),
  ],
  outdir,
  tsconfig: path.join(root, "packages/opencode/tsconfig.json"),
  dependencies: [path.join(root, "bun.lock"), path.join(root, "package.json"), path.join(root, "bunfig.toml")],
  executable: true,
  define: {
    OPENCODE_SOURCE_CLI: JSON.stringify(path.join(root, "packages/opencode/src/cli.ts")),
    OPENCODE_SCRIPT_WORKER_PATH: JSON.stringify("./script-worker.ts"),
    OPENCODE_CODEMODE_WORKER_PATH: JSON.stringify("./program-worker.ts"),
    OPENCODE_MODELS_DEV: await Bun.file(path.join(root, "packages/core/data/models-dev.json")).text(),
  },
})
const executable = path.join(outdir, manifest.entry)
const result = {
  label,
  executable,
  sha256: new Bun.CryptoHasher("sha256").update(await Bun.file(executable).arrayBuffer()).digest("hex"),
}
await Bun.write(path.join(outdir, "build.json"), JSON.stringify(result, null, 2))
console.log(JSON.stringify(result))
