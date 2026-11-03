import { expect, test } from "bun:test"
import path from "node:path"
import { tmpdir } from "../fixture/fixture"

test.skipIf(process.platform !== "win32")("published bytecode host upgrades both PTY routes and reconnects real Windows terminals", async () => {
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
    const input = JSON.parse(process.env.STODEX_TEST_BUILD_INPUT);
    const compile = Bun.build.bind(Bun);
    const observed = [];
    Bun.build = (options) => {
      observed.push({ bytecode: options.bytecode, target: options.target,
        executable: Boolean(options.compile), execArgv: options.compile?.execArgv });
      return compile(options);
    };
    await buildWorkerCache(input);
    await Bun.write(input.outdir + "/build-options.json", JSON.stringify(observed));
  `], {
    cwd: path.resolve(import.meta.dir, "../.."),
    env: { ...process.env, STODEX_TEST_BUILD_INPUT: JSON.stringify(input) },
    stdout: "pipe", stderr: "pipe", windowsHide: true, signal: AbortSignal.timeout(120_000),
  })
  const buildResult = await Promise.all([build.exited, new Response(build.stdout).text(), new Response(build.stderr).text()])
  expect(buildResult).toEqual([0, "", ""])
  expect(await Bun.file(path.join(outdir, "build-options.json")).json()).toEqual([
    { bytecode: true, target: "bun", executable: true, execArgv: ["--smol"] },
  ])
  const built = await Bun.file(path.join(outdir, "cache.json")).json() as { entry: string }
  const child = Bun.spawn([path.join(outdir, built.entry), path.join(tmp.path, "runtime")], {
    stdout: "pipe",
    stderr: "pipe",
    windowsHide: true,
    signal: AbortSignal.timeout(45_000),
  })
  const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()])
  expect({ code, stderr }).toEqual({ code: 0, stderr: "" })
  const lines = stdout.split(/\r?\n/)
  for (const surface of ["/pty", "/api/pty"]) {
    expect(lines).toContain(`${surface} create 200`)
    for (const stage of ["ticket 200", "opened", "received output", "closed 1000"]) {
      expect(lines.filter((line) => line === `${surface} ${stage}`)).toHaveLength(2)
    }
    expect(lines).toContain(`${surface} replayed output`)
    expect(lines).toContain(`${surface} deleted 204`)
  }
}, 180_000)
