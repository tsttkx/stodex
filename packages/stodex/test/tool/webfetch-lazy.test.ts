import { expect, test } from "bun:test"
import path from "node:path"

test("fresh legacy tool registry import does not initialize HTML converters", async () => {
  const child = Bun.spawn(
    [
      process.execPath,
      "--conditions=browser",
      "-e",
      `
    await import("./src/tool/registry")
    const converters = Object.keys(require.cache).filter(file => /(?:web-content|turndown|htmlparser2)/.test(file))
    if (converters.length) throw new Error(converters.join("\\n"))
    process.stdout.write("LEGACY_WEBFETCH_LAZY_IMPORT_OK\\n")
  `,
    ],
    {
      cwd: path.resolve(import.meta.dir, "../.."),
      env: { ...process.env, STODEX_DB: ":memory:" },
      stdout: "pipe",
      stderr: "pipe",
      signal: AbortSignal.timeout(15_000),
    },
  )
  const [code, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ])
  if (code !== 0) throw new Error(stderr || stdout)
  expect(stdout).toContain("LEGACY_WEBFETCH_LAZY_IMPORT_OK")
}, 20_000)
