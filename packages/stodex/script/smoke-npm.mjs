// node script/smoke-npm.mjs <stodex.tgz> <platform-package.tgz>
// Runs the installed release as a black box; no workspace modules or credentials.
import assert from "node:assert/strict"
import { execFile, spawn } from "node:child_process"
import { randomBytes } from "node:crypto"
import { once } from "node:events"
import { copyFile, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { promisify } from "node:util"

const archives = process.argv.slice(2)
assert.equal(archives.length, 2, "Pass the main and platform tarballs from the same build")
const files = await Promise.all(archives.map((file) => realpath(file)))
const parent = await realpath(tmpdir())
const root = await mkdtemp(path.join(parent, "stodex npm smoke "))
const project = path.join(root, "working project")
const config = path.join(root, "migrated user settings")
const prefix = path.join(root, "installation")
const home = path.join(root, "private home")
const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
  /^(PATH|PATHEXT|SYSTEMROOT|WINDIR|COMSPEC|SYSTEMDRIVE|OS|NUMBER_OF_PROCESSORS|LANG)$/i.test(key)))
Object.assign(env, {
  HOME: home, USERPROFILE: home, APPDATA: path.join(home, "roaming"), LOCALAPPDATA: path.join(home, "local"),
  TMPDIR: root, TMP: root, TEMP: root, XDG_CONFIG_HOME: path.join(home, "config"), XDG_CACHE_HOME: path.join(home, "cache"),
  XDG_DATA_HOME: path.join(home, "data"), XDG_STATE_HOME: path.join(home, "state"),
  STODEX_CONFIG_DIR: config, CLAUDE_CONFIG_DIR: config, STODEX_TEST_HOME: home,
  STODEX_DISABLE_MODELS_FETCH: "1", STODEX_DISABLE_AUTOUPDATE: "1", STODEX_DISABLE_EXTERNAL_SKILLS: "1",
  npm_config_offline: "true", npm_config_cache: path.join(root, "npm cache"), npm_config_userconfig: path.join(home, ".npmrc"),
})
const exec = promisify(execFile)
const options = { env, cwd: project, timeout: 120_000, windowsHide: true }
try {
  await Promise.all([project, config, prefix, home].map((dir) => mkdir(dir)))
  await writeFile(path.join(prefix, "package.json"), '{"private":true}')
  const args = ["install", "--prefix", prefix, "--offline", "--no-audit", "--no-fund", "--no-save", ...files]
  if (process.platform === "win32") {
    const cli = path.join(path.dirname(process.execPath), "node_modules/npm/bin/npm-cli.js")
    await exec(process.execPath, [cli, ...args], options)
  } else {
    await exec("npm", args, options)
  }
  const installed = path.join(prefix, "node_modules/stodex")
  const binary = path.join(installed, "bin/stodex.exe")
  const metadata = JSON.parse(await readFile(path.join(installed, "package.json"), "utf8"))
  if (process.platform === "darwin") await exec("/usr/bin/codesign", ["--verify", "--strict", binary], options)
  assert.equal((await exec(binary, ["--version"], options)).stdout.trim(), metadata.version)
  for (const name of ["stodex.jsonc", "stodex.json"])
    await assert.rejects(readFile(path.join(config, name)), { code: "ENOENT" })

  // Reproduce a clean first run followed by copying an existing JSON file.
  const template = path.join(config, "stodex.jsonc")
  const settings = path.join(config, "stodex.json")
  await writeFile(template, "{}")
  await writeFile(settings, JSON.stringify({ formatter: false, permission: { bash: "deny" } }))
  // Place a real foreign SQLite database in the otherwise empty data directory.
  // Both the default name and a channel-specific name must be ignored.
  const data = path.join(env.XDG_DATA_HOME, "stodex")
  const clean = { ...options, env: { ...env, XDG_DATA_HOME: path.join(home, "clean data") } }
  const basename = path.basename((await exec(binary, ["db", "path"], clean)).stdout.trim())
  assert.match(basename, /^stodex(?:-[\w.-]+)?\.db$/)
  await mkdir(data, { recursive: true })
  const seed = path.join(root, "fixture.sqlite")
  await exec(binary, ["db", "CREATE TABLE foreign_history AS SELECT 'foreign session' AS title", "--format", "json"],
    { ...options, env: { ...env, STODEX_DB: seed } })
  const original = await readFile(seed)
  assert.ok(original.subarray(0, 15).equals(Buffer.from("SQLite format 3")))
  const foreign = [...new Set(["opencode.db", basename.replace(/^stodex/, "opencode")])].map((name) => path.join(data, name))
  await Promise.all(foreign.map((file) => copyFile(seed, file)))
  assert.equal(path.resolve((await exec(binary, ["db", "path"],
    { ...options, env: { ...env, STODEX_DISABLE_CHANNEL_DB: "1" } })).stdout.trim()), path.join(data, "stodex.db"))
  const database = (await exec(binary, ["db", "path"], options)).stdout.trim()
  assert.equal(path.resolve(database), path.join(data, basename))
  const password = randomBytes(18).toString("hex")
  const child = spawn(binary, ["serve", "--hostname", "127.0.0.1", "--port", "0"], {
    ...options, timeout: 0, env: { ...env, STODEX_SERVER_USERNAME: "smoke", STODEX_SERVER_PASSWORD: password },
    stdio: ["ignore", "pipe", "pipe"],
  })
  const exited = once(child, "exit")
  child.stderr.resume()
  try {
    const listening = new Promise((resolve, reject) => {
      let startup = ""
      child.stdout.on("data", (chunk) => {
        startup += chunk
        const url = /stodex server listening on (http:\/\/127\.0\.0\.1:\d+)/.exec(startup)?.[1]
        if (url) resolve(url)
      })
      child.once("error", reject)
      child.once("exit", (code) => reject(new Error(`Installed server exited before listening: ${code}`)))
    })
    const abort = AbortSignal.timeout(30_000)
    const url = await Promise.race([listening, new Promise((_, reject) =>
      abort.addEventListener("abort", () => reject(abort.reason), { once: true }))])
    const headers = { Authorization: "Basic " + Buffer.from("smoke:" + password).toString("base64"),
      "x-stodex-directory": encodeURIComponent(project), "Content-Type": "application/json" }
    const api = async (route, init) => {
      const response = await fetch(url + route, { ...init, headers, signal: AbortSignal.timeout(30_000) })
      assert.equal(response.status, 200, route)
      return response.json()
    }
    assert.equal((await api("/api/health")).healthy, true)
    const permissions = "/config/permission-source/userSettings"
    assert.deepEqual((await api(permissions)).permission, { bash: "deny" })
    await api(permissions, { method: "PUT", body: JSON.stringify({ permission: { bash: "ask" } }) })
    assert.deepEqual(JSON.parse(await readFile(settings, "utf8")).permission, { bash: "ask" })
    assert.equal(JSON.parse(await readFile(settings, "utf8")).formatter, false)
    assert.equal(await readFile(template, "utf8"), "{}")
    const session = (await api("/api/session", { method: "POST", body: JSON.stringify({ location: { directory: project } }) })).data
    assert.match(session.id, /^ses_[\w-]+$/)
    assert.equal((await api("/api/session/" + session.id)).data.id, session.id)
    const independent = await exec(binary, ["db", `SELECT id FROM session WHERE id='${session.id}'`, "--format", "json"], options)
    assert.deepEqual(JSON.parse(independent.stdout), [{ id: session.id }])
    const foreignTable = await exec(binary, ["db", "SELECT name FROM sqlite_master WHERE name='foreign_history'", "--format", "json"], options)
    assert.deepEqual(JSON.parse(foreignTable.stdout), [])
    for (const file of foreign) assert.ok((await readFile(file)).equals(original))
    // The same saved session is visible under the Stodex name and absent if its
    // only copy is a consistent SQLite backup under the old name.
    const list = ["session", "list", "--format", "json"]
    assert.ok(JSON.parse((await exec(binary, list, options)).stdout).some((row) => row.id === session.id))
    const otherData = path.join(home, "old history only")
    const archived = path.join(otherData, "stodex", "opencode.db")
    await mkdir(path.dirname(archived), { recursive: true })
    await exec(binary, ["db", `VACUUM INTO '${archived.replaceAll("'", "''")}'`, "--format", "json"], options)
    const archivedBytes = await readFile(archived)
    const isolated = { ...options, env: { ...env, XDG_DATA_HOME: otherData, STODEX_DISABLE_CHANNEL_DB: "1" } }
    assert.deepEqual(JSON.parse((await exec(binary, list, isolated)).stdout), [])
    assert.ok((await readFile(archived)).equals(archivedBytes))
    console.log(JSON.stringify({ version: metadata.version, platform: process.platform, arch: process.arch,
      offlineInstall: true, emptySettings: true, migratedPermissions: true, ignoredForeignDatabases: true,
      oldSessionNotListed: true, persistedSession: true }))
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill()
    const force = setTimeout(() => child.kill("SIGKILL"), 5_000)
    try { await exited } finally { clearTimeout(force) }
  }
} finally {
  // Remove only our generated, canonical temporary directory.
  const target = await realpath(root)
  assert.equal(path.dirname(target), parent)
  assert.ok(path.basename(target).startsWith("stodex npm smoke "))
  await rm(target, { recursive: true, force: true, maxRetries: 5 })
}
