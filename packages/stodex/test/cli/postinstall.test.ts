import { expect, test } from "bun:test"
import { copyFile, link, mkdir, readFile } from "node:fs/promises"
import path from "node:path"
import { tmpdir } from "../fixture/fixture"

const node = requireNode()
const platform = process.platform === "win32" ? "windows" : process.platform
const names = [`stodex-${platform}-${process.arch}`, `stodex-${platform}-${process.arch}-baseline`]

test("postinstall uses installed platform packages from a path containing spaces and shell characters", async () => {
  await using temporary = await tmpdir()
  const fixture = await prepare(temporary.path)
  await Promise.all(
    names.map(async (name) => {
      const directory = path.join(fixture.directory, "node_modules", name)
      await mkdir(path.join(directory, "bin"), { recursive: true })
      await Bun.write(path.join(directory, "package.json"), JSON.stringify({ name, version: "0.0.0-postinstall-test" }))
      await link(
        fixture.binary,
        path.join(directory, "bin", process.platform === "win32" ? "stodex.exe" : "stodex"),
      ).catch(() =>
        copyFile(fixture.binary, path.join(directory, "bin", process.platform === "win32" ? "stodex.exe" : "stodex")),
      )
    }),
  )
  const result = await install(fixture)
  expect(result.code, result.stderr).toBe(0)
  expect(await Bun.file(fixture.log).exists()).toBe(false)
  await verify(fixture.directory)
}, 30_000)

test("postinstall runs the lifecycle npm CLI with Node when optional packages are missing", async () => {
  await using temporary = await tmpdir()
  const fixture = await prepare(temporary.path)
  const result = await install(fixture)
  expect(result.code, result.stderr).toBe(0)
  const calls = (await readFile(fixture.log, "utf8"))
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as string[])
  expect(calls).toHaveLength(1)
  expect(calls[0].at(-1)).toMatch(/^stodex-.+@0\.0\.0-postinstall-test$/)
  expect(calls[0][calls[0].indexOf("--prefix") + 1]).toContain("temporary install files")
  await verify(fixture.directory)
}, 30_000)

test("postinstall uses Node's npm for a local optional package when the active manager is not npm", async () => {
  await using temporary = await tmpdir()
  const fixture = await prepare(temporary.path)
  const sources = path.join(temporary.path, "local platform packages")
  await Promise.all(
    names.map(async (name) => {
      const directory = path.join(sources, name)
      await mkdir(path.join(directory, "bin"), { recursive: true })
      await Bun.write(path.join(directory, "package.json"), JSON.stringify({ name, version: "0.0.0-postinstall-test" }))
      await link(
        fixture.binary,
        path.join(directory, "bin", process.platform === "win32" ? "stodex.exe" : "stodex"),
      ).catch(() =>
        copyFile(fixture.binary, path.join(directory, "bin", process.platform === "win32" ? "stodex.exe" : "stodex")),
      )
    }),
  )
  await Bun.write(
    path.join(fixture.directory, "package.json"),
    JSON.stringify({
      name: "stodex-ai",
      version: "0.0.0-postinstall-test",
      optionalDependencies: Object.fromEntries(
        names.map((name) => [name, `file:${path.join(sources, name).replaceAll("\\", "/")}`]),
      ),
    }),
  )
  const manager = path.join(temporary.path, "pnpm.cjs")
  await Bun.write(manager, 'throw new Error("A non-npm package manager must not receive npm flags")')
  const result = await install(fixture, {
    npm_execpath: manager,
    npm_config_registry: "http://127.0.0.1:1",
    npm_config_audit: "false",
    npm_config_fund: "false",
    npm_config_update_notifier: "false",
  })
  expect(result.code, result.stderr).toBe(0)
  expect(await Bun.file(fixture.log).exists()).toBe(false)
  await verify(fixture.directory)
}, 30_000)

test("postinstall reports failed optional-package recovery without accepting a missing binary", async () => {
  await using temporary = await tmpdir()
  const fixture = await prepare(temporary.path)
  const result = await install(fixture, { STODEX_INSTALL_FIXTURE_FAIL: "1" })
  expect(result.code).toBe(1)
  expect(result.stderr).toContain("Local npm fixture refused the install")
  expect(result.stderr).toContain("failed to install the right stodex CLI package")
  expect(result.stderr).toContain(names[0])
  expect(await Bun.file(path.join(fixture.directory, "bin", "stodex.exe")).exists()).toBe(false)
}, 30_000)

test("postinstall does not download undeclared platform packages", async () => {
  await using temporary = await tmpdir()
  const fixture = await prepare(temporary.path)
  await Bun.write(
    path.join(fixture.directory, "package.json"),
    JSON.stringify({ name: "stodex-ai", version: "0.0.0-postinstall-test" }),
  )
  const result = await install(fixture)
  expect(result.code).toBe(1)
  expect(result.stderr).toContain("Try manually installing")
  expect(await Bun.file(fixture.log).exists()).toBe(false)
}, 30_000)

async function prepare(directory: string) {
  const installed = path.join(directory, "installed package & path")
  const npm = path.join(directory, "npm tools & path", "npm-cli.js")
  const temporary = path.join(directory, "temporary install files")
  const config = path.join(directory, "user configuration")
  const binary = path.join(directory, process.platform === "win32" ? "fixture-native.exe" : "fixture-native")
  await Promise.all([mkdir(installed), mkdir(path.dirname(npm)), mkdir(temporary), mkdir(config)])
  await copyFile(node, binary)
  await copyFile(path.resolve(import.meta.dir, "../../script/postinstall.mjs"), path.join(installed, "postinstall.mjs"))
  await copyFile(path.join(import.meta.dir, "fixtures/postinstall-npm-cli.cjs"), npm)
  await Bun.write(
    path.join(installed, "package.json"),
    JSON.stringify({
      name: "stodex-ai",
      version: "0.0.0-postinstall-test",
      optionalDependencies: Object.fromEntries(names.map((name) => [name, "0.0.0-postinstall-test"])),
    }),
  )
  const log = path.join(directory, "npm calls.jsonl")
  return {
    directory: installed,
    binary,
    log,
    env: {
      ...Object.fromEntries(
        Object.entries(process.env).filter(([name]) =>
          /^(?:PATH|PATHEXT|SYSTEMROOT|SYSTEMDRIVE|WINDIR|COMSPEC|LANG|LC_ALL)$/i.test(name),
        ),
      ),
      HOME: config,
      USERPROFILE: config,
      XDG_CONFIG_HOME: config,
      npm_execpath: npm,
      npm_config_userconfig: path.join(config, ".npmrc"),
      npm_config_cache: path.join(config, "npm cache"),
      TMP: temporary,
      TEMP: temporary,
      TMPDIR: temporary,
      STODEX_INSTALL_FIXTURE_ROOT: directory,
      STODEX_INSTALL_FIXTURE_LOG: log,
      STODEX_INSTALL_FIXTURE_BINARY: binary,
    },
  }
}

async function install(fixture: Awaited<ReturnType<typeof prepare>>, env: Record<string, string> = {}) {
  const child = Bun.spawn([node, path.join(fixture.directory, "postinstall.mjs")], {
    cwd: fixture.directory,
    env: { ...fixture.env, ...env },
    stdout: "pipe",
    stderr: "pipe",
    signal: AbortSignal.timeout(20_000),
  })
  const [code, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ])
  return { code, stdout, stderr }
}

async function verify(directory: string) {
  const child = Bun.spawn([path.join(directory, "bin", "stodex.exe"), "--version"], {
    cwd: directory,
    stdout: "pipe",
    stderr: "pipe",
    signal: AbortSignal.timeout(5_000),
  })
  const [code, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ])
  expect(code, stderr).toBe(0)
  expect(stdout).toMatch(/^v\d+\.\d+\.\d+/)
}

function requireNode() {
  const executable = Bun.which("node")
  if (!executable) throw new Error("Postinstall integration tests require Node.js")
  return executable
}
