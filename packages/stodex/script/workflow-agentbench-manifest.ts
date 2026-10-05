import assert from "node:assert/strict"
import path from "node:path"

// Prepare reproducible task selection only. This neither executes a benchmark
// nor makes the evaluator files inaccessible to a model with host shell access.
const commit = "d1e4a10db08c87075c78972e48ecc182be03e2d5"
const seed = "stodex-review-dev-1"
const root = path.resolve(process.argv[2] ?? "D:/stodex-tests/agentbench-reference-d1e4a10")
const files = [
  "data/dbbench/dev.jsonl",
  "data/os_interaction/data/dev.json",
  "src/server/tasks/dbbench/task.py",
  "src/server/tasks/dbbench/result_processor.py",
  "src/server/tasks/os_interaction/task.py",
  "configs/tasks/dbbench.yaml",
  "configs/tasks/os.yaml",
]
const sources = await Promise.all(
  files.map(async (file) => ({
    file,
    url: `https://raw.githubusercontent.com/THUDM/AgentBench/${commit}/${file}`,
    sha256: hash(await Bun.file(path.join(root, file.replaceAll("/", "_"))).arrayBuffer()),
  })),
)
const tasks = (
  await Promise.all(
    ["db", "os"].map(async (suite) => {
      const content = await Bun.file(path.join(root, files[suite === "db" ? 0 : 1].replaceAll("/", "_"))).text()
      const entries: unknown[] =
        suite === "db"
          ? content
              .trim()
              .split(/\r?\n/)
              .map((line) => JSON.parse(line))
          : JSON.parse(content)
      assert.ok(Array.isArray(entries))
      const candidates = entries.map((value, index) => {
        assert.ok(value && typeof value === "object" && !Array.isArray(value))
        const entry = value as Record<string, unknown>
        assert.equal(typeof entry.description, "string")
        const labels = suite === "db" ? entry.type : entry.labels
        assert.ok(Array.isArray(labels) && labels.every((item) => typeof item === "string") && labels.length)
        const category = suite === "db" ? labels[0] : [...labels].sort().join("+")
        const id = `${suite}:dev:${index}`
        return {
          id,
          sourceIndex: index,
          suite,
          category,
          recordSHA256: hash(JSON.stringify(entry)),
          selectionKey: hash(`${seed}:${id}`),
          prompt: {
            description: entry.description,
            ...(suite === "db" && typeof entry.evidence === "string" ? { evidence: entry.evidence } : {}),
            ...(suite === "db" && typeof entry.add_description === "string"
              ? { add_description: entry.add_description }
              : {}),
          },
        }
      })
      // One per category first, then fill by a fixed hash order. The selection
      // never consults answers, implementations, model scores or past runs.
      const ranked = candidates.toSorted((a, b) => a.selectionKey.localeCompare(b.selectionKey))
      const categories = [...new Set(ranked.map((item) => item.category))].sort()
      const covered = categories.map((category) => ranked.find((item) => item.category === category)!)
      const selected = [...covered, ...ranked.filter((item) => !covered.includes(item))].slice(0, 10)
      assert.equal(selected.length, 10)
      assert.equal(new Set(selected.map((item) => item.id)).size, 10)
      return selected
    }),
  )
).flat()
const manifest = {
  repository: "THUDM/AgentBench",
  commit,
  seed,
  status: "selection-only-not-executed",
  protocol: "Stodex workflow experiment; not an official leaderboard submission",
  isolationVerified: false,
  sources,
  tasks,
}
const output = path.join(root, "selection.json")
const serialized = JSON.stringify(manifest, null, 2) + "\n"
if (await Bun.file(output).exists())
  assert.equal(await Bun.file(output).text(), serialized, "Frozen selection changed; use a new experiment directory")
await Bun.write(output, serialized)
console.log(
  JSON.stringify({ output, sha256: hash(serialized), tasks: tasks.length, scores: null, isolationVerified: false }),
)

function hash(value: string | ArrayBuffer) {
  return new Bun.CryptoHasher("sha256").update(value).digest("hex")
}
