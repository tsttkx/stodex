import { expect, test } from "bun:test"
import path from "node:path"

test.each(["--version", "-v"])("%s returns without loading CLI or configuration services", async (flag) => {
  const child = Bun.spawn({
    cmd: [process.execPath, "-e", `
      process.argv = [process.execPath, "./src/index.ts", ${JSON.stringify(flag)}]
      await import("./src/index.ts")
      const loaded = Object.keys(require.cache).map(file => file.replaceAll("\\\\", "/"))
      const unexpected = loaded.filter(file => /packages\\/(?:tui\\/|opencode\\/src\\/(?:cli|config))/.test(file))
      if (unexpected.length) throw new Error(unexpected.join("\\n"))
      process.stdout.write("VERSION_FAST_PATH_OK\\n")
    `],
    cwd: path.resolve(import.meta.dir, "../.."),
    stdout: "pipe",
    stderr: "pipe",
    signal: AbortSignal.timeout(10_000),
  })
  const [code, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ])
  if (code !== 0) throw new Error(stderr || stdout)
  expect(stdout).toBe("local\nVERSION_FAST_PATH_OK\n")
})
