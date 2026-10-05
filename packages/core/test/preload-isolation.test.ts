import { expect, test } from "bun:test"
import fs from "node:fs/promises"
import path from "node:path"

test.each(["core", "opencode"])("the %s test preload isolates database writes from inherited Stodex database settings", async (pkg) => {
  const root = path.resolve(import.meta.dir, "..")
  await fs.mkdir(path.join(root, ".tmp"), { recursive: true })
  const directory = await fs.mkdtemp(path.join(root, ".tmp", "preload-isolation-"))
  const external = path.join(directory, "external.db")
  const fixture = path.join(directory, "probe.test.ts")
  const sentinel = "This external database must not be opened by tests"
  await Bun.write(external, sentinel)
  await Bun.write(fixture, `
import { expect, test } from "bun:test"
import { Effect } from "effect"
import { Database } from "../../src/database/database"
import { LayerNode } from "../../src/effect/layer-node"
test("isolated database accepts writes", async () => {
  expect(Database.path()).toBe(":memory:")
  await Effect.runPromise(Effect.gen(function* () {
    const database = yield* Database.Service
    yield* database.db.run("CREATE TABLE isolation_probe (value TEXT NOT NULL)")
    yield* database.db.run("INSERT INTO isolation_probe VALUES ('private test write')")
    expect(yield* database.db.all("SELECT value FROM isolation_probe")).toEqual([{ value: "private test write" }])
  }).pipe(Effect.provide(LayerNode.compile(Database.node))))
  // This subprocess verifies preload isolation, not the unrelated application
  // shutdown graph imported by OpenCode's test-suite teardown.
  console.log("ISOLATED_DATABASE_WRITE_CONFIRMED")
  process.exit(0)
})
`)
  const child = Bun.spawn([process.execPath, "test", fixture, "--timeout", "10000"], {
    cwd: path.resolve(root, "..", pkg),
    env: {
      ...process.env,
      STODEX_DB: external,
      OPENCODE_DB: external,
      HOME: directory,
      USERPROFILE: directory,
      OPENCODE_TEST_HOME: directory,
      XDG_DATA_HOME: path.join(directory, "data"),
      XDG_STATE_HOME: path.join(directory, "state"),
      XDG_CONFIG_HOME: path.join(directory, "config"),
      XDG_CACHE_HOME: path.join(directory, "cache"),
      STODEX_CONFIG_DIR: path.join(directory, "config"),
      OPENCODE_CONFIG_DIR: path.join(directory, "config"),
      CLAUDE_CONFIG_DIR: path.join(directory, "config"),
      STODEX_AGENT_HOST_STATE: path.join(directory, "hosts"),
    },
    stdout: "pipe",
    stderr: "pipe",
  })
  const timer = setTimeout(() => child.kill(), 20_000)
  try {
    const [code, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ])
    expect({ code, errors: code === 0 ? "" : stdout + stderr }).toEqual({ code: 0, errors: "" })
    expect(stdout).toContain("ISOLATED_DATABASE_WRITE_CONFIRMED")
    expect(await Bun.file(external).text()).toBe(sentinel)
    expect(await Bun.file(`${external}-wal`).exists()).toBe(false)
  } finally {
    clearTimeout(timer)
    child.kill()
    await child.exited
    await fs.rm(directory, { recursive: true, force: true })
  }
}, 30_000)

test("the standalone HTTP API exerciser overrides both inherited database aliases", async () => {
  const root = path.resolve(import.meta.dir, "..")
  await fs.mkdir(path.join(root, ".tmp"), { recursive: true })
  const directory = await fs.mkdtemp(path.join(root, ".tmp", "exercise-isolation-"))
  const external = path.join(directory, "external.db")
  const configured = path.join(directory, "exercise.db")
  const sentinel = "This external database must not be opened by the exerciser"
  await Bun.write(external, sentinel)
  const environment = path.resolve(root, "../opencode/test/server/httpapi-exercise/environment.ts").replaceAll("\\", "/")
  const database = path.join(root, "src/database/database.ts").replaceAll("\\", "/")
  const child = Bun.spawn([process.execPath, "-e", `
    const { exerciseDatabasePath } = await import(${JSON.stringify(environment)});
    const { Database } = await import(${JSON.stringify(database)});
    console.log(JSON.stringify({ selected: Database.path(), configured: exerciseDatabasePath }));
  `], {
    cwd: root,
    env: {
      ...process.env,
      STODEX_DB: external,
      OPENCODE_DB: external,
      OPENCODE_HTTPAPI_EXERCISE_DB: configured,
      OPENCODE_HTTPAPI_EXERCISE_GLOBAL: directory,
      HOME: directory,
      USERPROFILE: directory,
      OPENCODE_TEST_HOME: directory,
      XDG_DATA_HOME: path.join(directory, "data"),
      XDG_STATE_HOME: path.join(directory, "state"),
      XDG_CONFIG_HOME: path.join(directory, "config"),
      XDG_CACHE_HOME: path.join(directory, "cache"),
      STODEX_CONFIG_DIR: path.join(directory, "config"),
      OPENCODE_CONFIG_DIR: path.join(directory, "config"),
      CLAUDE_CONFIG_DIR: path.join(directory, "config"),
    },
    stdout: "pipe",
    stderr: "pipe",
  })
  const timer = setTimeout(() => child.kill(), 10_000)
  try {
    const [code, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ])
    expect({ code, errors: code === 0 ? "" : stderr }).toEqual({ code: 0, errors: "" })
    expect(JSON.parse(stdout)).toEqual({ selected: configured, configured })
    expect(await Bun.file(external).text()).toBe(sentinel)
  } finally {
    clearTimeout(timer)
    child.kill()
    await child.exited
    await fs.rm(directory, { recursive: true, force: true })
  }
}, 20_000)
