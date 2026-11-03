import { expect, test } from "bun:test"
import fs from "node:fs/promises"
import path from "node:path"
import { tmpdir } from "./fixture/tmpdir"
import { startupEnvironment } from "./fixture/startup-environment"

test("Global can be required synchronously with all directories and Flock ready", async () => {
  await using temp = await tmpdir()
  const env = await environment(temp.path)
  const result = await probe(env)
  expect({ code: result.code, stderr: result.stderr }).toEqual({ code: 0, stderr: "" })
  expect(JSON.parse(result.stdout)).toEqual({
    directories: {
      data: path.join(env.XDG_DATA_HOME, "stodex"),
      config: path.join(env.XDG_CONFIG_HOME, "stodex"),
      state: path.join(env.XDG_STATE_HOME, "stodex"),
      tmp: path.join(env.TMPDIR, "stodex"),
      log: path.join(env.XDG_DATA_HOME, "stodex/log"),
      bin: path.join(env.XDG_CACHE_HOME, "stodex/bin"),
      repos: path.join(env.XDG_DATA_HOME, "stodex/repos"),
    },
    lockRoot: path.join(env.XDG_STATE_HOME, "stodex/locks"),
    plansExist: false,
  })
  const repeated = await Promise.all([probe(env), probe(env)])
  for (const next of repeated) expect(next).toEqual(result)
}, 15_000)

test.each(["config", "log"])("Global propagates a file blocking its %s parent directory", async (name) => {
  await using temp = await tmpdir()
  const env = await environment(temp.path)
  const target = name === "config"
    ? env.XDG_CONFIG_HOME
    : path.join(env.XDG_DATA_HOME, "stodex")
  if (name === "config") await fs.rmdir(target)
  await fs.mkdir(path.dirname(target), { recursive: true })
  await Bun.write(target, "keep this file")
  const result = await probe(env)
  expect(result.code).toBe(1)
  expect(result.stderr).toContain("ENOTDIR")
  expect(await Bun.file(target).text()).toBe("keep this file")
})

test.skipIf(process.platform !== "win32")("Global accepts an existing Windows READONLY directory", async () => {
  await using temp = await tmpdir()
  const env = await environment(temp.path)
  const target = path.join(env.XDG_CONFIG_HOME, "stodex")
  await fs.mkdir(target)
  expect((await command(["attrib.exe", "+R", target])).code).toBe(0)
  try {
    const result = await probe(env)
    expect({ code: result.code, stderr: result.stderr }).toEqual({ code: 0, stderr: "" })
  } finally {
    expect((await command(["attrib.exe", "-R", target])).code).toBe(0)
  }
})

test.skipIf(process.platform !== "win32" && process.getuid?.() === 0)(
  "Global propagates directory permission failures",
  async () => {
    await using temp = await tmpdir()
    const env = await environment(temp.path)
    const identity = process.platform === "win32"
      ? (await command(["whoami.exe", "/user", "/fo", "csv", "/nh"])).stdout.match(/S-1-\d+(?:-\d+)+/)?.[0]
      : undefined
    if (process.platform === "win32") {
      expect(identity).toBeDefined()
      expect((await command(["icacls.exe", env.XDG_CONFIG_HOME, "/deny", `*${identity}:(AD)`])).code).toBe(0)
    }
    if (process.platform !== "win32") await fs.chmod(env.XDG_CONFIG_HOME, 0o500)
    try {
      const result = await probe(env)
      expect(result.code).toBe(1)
      expect(result.stderr).toMatch(/EACCES|EPERM/)
    } finally {
      if (process.platform === "win32")
        expect((await command(["icacls.exe", env.XDG_CONFIG_HOME, "/remove:d", `*${identity}`])).code).toBe(0)
      if (process.platform !== "win32") await fs.chmod(env.XDG_CONFIG_HOME, 0o700)
    }
  },
)

async function environment(directory: string) {
  const temporary = path.join(directory, "tmp")
  await fs.mkdir(temporary)
  return {
    ...await startupEnvironment(directory),
    TEMP: temporary,
    TMP: temporary,
    TMPDIR: temporary,
  }
}

function probe(env: Awaited<ReturnType<typeof environment>>) {
  return command([process.execPath, "-e", `
    import { existsSync, readdirSync, statSync } from "node:fs";
    import path from "node:path";
    const { Global } = require(${JSON.stringify(path.resolve(import.meta.dir, "../src/global.ts"))});
    const directories = Object.fromEntries(["data", "config", "state", "tmp", "log", "bin", "repos"].map((name) => {
      if (!statSync(Global.Path[name]).isDirectory()) throw new Error(name + " was unavailable after require");
      return [name, Global.Path[name]];
    }));
    const { Flock } = require(${JSON.stringify(path.resolve(import.meta.dir, "../src/util/flock.ts"))});
    const lease = await Flock.acquire("global:startup", { timeoutMs: 2000 });
    try {
      const lockRoot = path.join(Global.Path.state, "locks");
      if (readdirSync(lockRoot).length !== 1) throw new Error("Global did not initialize Flock's state directory");
      console.log(JSON.stringify({ directories, lockRoot, plansExist: existsSync(Global.Path.plans) }));
    } finally {
      await lease.release();
    }
  `], env)
}

async function command(args: string[], env?: NodeJS.ProcessEnv) {
  const child = Bun.spawn(args, {
    cwd: path.resolve(import.meta.dir, ".."),
    env,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    signal: AbortSignal.timeout(10_000),
  })
  const [code, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ])
  return { code, stdout, stderr }
}
