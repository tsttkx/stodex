import { expect, test } from "bun:test"
import path from "node:path"
import { tmpdir } from "../fixture/fixture"

test.skipIf(process.platform !== "win32")("published native host upgrades and executes a real Windows terminal", async () => {
  await using tmp = await tmpdir()
  const outdir = path.join(tmp.path, "build")
  const input = {
    entry: path.join(import.meta.dir, "fixtures/session-host-pty.ts"),
    outdir,
    executable: true,
  }
  // Compile in a fresh Bun process, as publishing does. The test runner has
  // already loaded backend modules through its preload and cannot rebundle them reliably.
  const build = Bun.spawn([process.execPath, "-e", `
    import { buildWorkerCache } from "./script/worker-build";
    await buildWorkerCache(JSON.parse(process.env.STODEX_TEST_BUILD_INPUT));
  `], {
    cwd: path.resolve(import.meta.dir, "../.."),
    env: { ...process.env, STODEX_TEST_BUILD_INPUT: JSON.stringify(input) },
    stdout: "pipe", stderr: "pipe", windowsHide: true, signal: AbortSignal.timeout(120_000),
  })
  const buildResult = await Promise.all([build.exited, new Response(build.stdout).text(), new Response(build.stderr).text()])
  expect(buildResult).toEqual([0, "", ""])
  const built = await Bun.file(path.join(outdir, "cache.json")).json() as { entry: string }
  const child = Bun.spawn([path.join(outdir, built.entry), path.join(tmp.path, "runtime")], {
    stdout: "pipe",
    stderr: "pipe",
    windowsHide: true,
    signal: AbortSignal.timeout(45_000),
  })
  const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()])
  expect({ code, stderr }).toEqual({ code: 0, stderr: "" })
  expect(stdout).toContain("create 200")
  expect(stdout).toContain("ticket 200")
  expect(stdout).toContain("opened")
  expect(stdout).toContain("received output")
}, 180_000)
