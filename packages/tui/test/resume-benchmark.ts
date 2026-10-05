import { fileURLToPath } from "node:url"
import { resumeBenchmarkBaseline } from "./resume-benchmark-preload"

// Run from packages/tui: bun run test/resume-benchmark.ts
// Each process measures the actual Ink screen and excludes its own warm-up.
const directory = fileURLToPath(new URL("../", import.meta.url))
const order = ["before", "after", "after", "before"] as const
const measurements: {
  version: "before" | "after"
  scenario: { name: string; count: number; connectMs: number; listMs?: number }
  samples: { elapsedMs: number; pages: number; [key: string]: number }[]
}[] = []
const modules = ["index.tsx", "state.tsx", "bootstrap.ts", "session-runtime.ts"]
const sourceHashes = Object.fromEntries(await Promise.all(modules.map(async (name) => [
  name, new Bun.CryptoHasher("sha256").update(await Bun.file(new URL(`../src-ink/${name}`, import.meta.url)).arrayBuffer()).digest("hex"),
])))

for (const [index, version] of order.entries()) {
  console.log(`Resume benchmark ${index + 1}/${order.length}: ${version}`)
  const process = Bun.spawn([
    "bun", "test", "--preload", "./test/resume-benchmark-preload.ts", "test/app-render.test.tsx",
    "--test-name-pattern", "^resume performance benchmark$",
  ], { cwd: directory, env: { ...Bun.env, STODEX_RESUME_BENCHMARK: version }, stdout: "pipe", stderr: "pipe" })
  const [stdout, stderr, status] = await Promise.all([
    new Response(process.stdout).text(), new Response(process.stderr).text(), process.exited,
  ])
  await Bun.write(new URL(`../.tmp/resume-benchmark-${index + 1}-${version}.log`, import.meta.url), stdout + stderr)
  if (status !== 0) throw new Error(`Resume benchmark ${version} failed; inspect .tmp/resume-benchmark-${index + 1}-${version}.log`)
  // Ink can emit terminal-reset sequences before the console record.
  const records = (stdout + stderr).split(/\r?\n/).filter(line => line.includes("RESUME_BENCHMARK "))
  if (!records.length) throw new Error(`No benchmark results for ${version}`)
  measurements.push(...records.map(line => JSON.parse(line.slice(line.indexOf("RESUME_BENCHMARK ") + "RESUME_BENCHMARK ".length)) as typeof measurements[number]))
}

for (const name of modules) {
  const checksum = new Bun.CryptoHasher("sha256").update(await Bun.file(new URL(`../src-ink/${name}`, import.meta.url)).arrayBuffer()).digest("hex")
  if (checksum !== sourceHashes[name]) throw new Error(`Resume source changed during measurement: ${name}; rerun with stable sources`)
}

const results = [...new Set(measurements.map(item => item.scenario.name))].map(scenario => {
  const samples = Object.fromEntries(order.slice(0, 2).map(version => [version,
    measurements.filter(item => item.version === version && item.scenario.name === scenario).flatMap(item => item.samples),
  ]))
  const medians = Object.fromEntries(order.slice(0, 2).map(version => {
    const sorted = samples[version]!.map(sample => sample.elapsedMs).toSorted((left, right) => left - right)
    if (!sorted.length) throw new Error(`No samples for ${version}/${scenario}`)
    return [version, (sorted[Math.floor((sorted.length - 1) / 2)]! + sorted[Math.floor(sorted.length / 2)]!) / 2]
  }))
  return {
    scenario,
    beforeMedianMs: medians.before,
    afterMedianMs: medians.after,
    reductionPercent: (medians.before! - medians.after!) / medians.before! * 100,
    samples,
  }
})
await Bun.write(new URL("./resume-benchmark-results.json", import.meta.url), JSON.stringify({
  date: new Date().toISOString(),
  runtime: `Bun ${Bun.version}`,
  platform: `${process.platform} ${process.arch}`,
  baseline: { commit: resumeBenchmarkBaseline, modules, scope: "Complete committed versions of these four modules; all other code and fixtures shared with after." },
  afterSourceSha256: sourceHashes,
  measurement: "Enter in /resume to first actual Ink screen containing last history message; 5 ms polling.",
  fixture: "Real TuiRoot and Ink, complete synthetic plain-text history, loopback HTTP fixture server with persistent SSE.",
  order,
  warmups: "One excluded run per scenario per process.",
  statistics: "Median; reductionPercent = (before - after) / before * 100. Negative means regression.",
  scenarios: measurements.slice(0, measurements.length / order.length).map(item => item.scenario),
  results,
  command: "From packages/tui: bun run test/resume-benchmark.ts",
  limitations: [
    "This measures UI navigation through synthetic HTTP fixtures, not the user's actual slow session or a real Session host/database startup.",
    "Both versions use the same current renderer and session-screen implementation; this is a four-module committed navigation baseline, not a full old executable comparison.",
    "Cold connection and slow session-list delays are simulated; no production speedup percentage follows from those scenarios.",
    "All synthetic history is fetched; plain-text user messages do not model rich tool outputs or long Markdown replies.",
    "Background reconciliation may still be running when the final message is visible; request counts are those observed at that frame.",
    "Only 14 measured runs per version/scenario; scheduler, JIT, filesystem, and concurrent machine activity can affect timings.",
  ],
}, null, 2) + "\n")
console.log(JSON.stringify(results.map(({ scenario, beforeMedianMs, afterMedianMs, reductionPercent }) => ({
  scenario, beforeMedianMs, afterMedianMs, reductionPercent,
})), null, 2))
