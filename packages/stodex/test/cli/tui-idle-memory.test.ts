import { expect, test } from "bun:test"
import { fileURLToPath } from "node:url"
import { tmpdir } from "../fixture/fixture"

test.each(["production", "development"])("TUI rendering preserves the process's %s mode", async (mode) => {
  await using directory = await tmpdir()
  const child = Bun.spawn([process.execPath, "test/fixtures/idle-render-memory.tsx"], {
    cwd: fileURLToPath(new URL("../../../tui", import.meta.url)),
    env: {
      ...process.env,
      NODE_ENV: mode,
      BUN_RUNTIME_TRANSPILER_CACHE_PATH: directory.path + "/transpiler",
      STODEX_CONFIG_DIR: directory.path,
      STODEX_MEMORY_PRELOAD: "1",
      STODEX_MEMORY_RENDERS: "50",
      STODEX_MEMORY_SNAPSHOT: undefined,
    },
    stdout: "pipe", stderr: "pipe",
  })
  const [code, stdout, stderr] = await Promise.all([
    child.exited, new Response(child.stdout).text(), new Response(child.stderr).text(),
  ])
  expect({ code, stderr }).toEqual({ code: 0, stderr: "" })
  const result = JSON.parse(stdout.slice(stdout.indexOf('{"env":')))
  expect(result.env).toBe(mode)
  expect(result.samples).toHaveLength(4)
  if (mode === "development") {
    expect(result.samples.at(-1).measures).toBeGreaterThan(0)
    return
  }
  expect(result.samples.map((sample: { measures: number }) => sample.measures)).toEqual([0, 0, 0, 0])
  // Permit JIT/allocator noise, but reject sustained growth in this idle fixture.
  expect(result.samples.at(-1).rss - result.samples[0].rss).toBeLessThan(64 * 1024 * 1024)
}, 30_000)
