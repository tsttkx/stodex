import { expect, test } from "bun:test"
import path from "node:path"
import { Global } from "../src/global"
import { GlobalPaths } from "../src/global-paths"
import { Flag } from "../src/flag/flag"
import { Flags } from "../src/flag/values"
import { Flock } from "../src/util/flock"
import { FlockAsync } from "../src/util/flock-async"
import { SessionID } from "@stodex-ai/schema/session-id"
import { SessionIDValue } from "@stodex-ai/schema/session-id-value"
import { tmpdir } from "./fixture/tmpdir"
import { startupEnvironment } from "./fixture/startup-environment"

test("bootstrap values and a fresh real lock do not load Effect", async () => {
  await using temporary = await tmpdir()
  const env = await startupEnvironment(temporary.path)
  const child = Bun.spawn([process.execPath, "-e", String.raw`
    Bun.plugin({ name: "reject-bootstrap-effect", setup(build) {
      build.onLoad({ filter: /[\\/]effect[\\/](?:src|dist)[\\/]/ }, () => {
        throw new Error("Effect loaded before acquiring the host lock");
      });
    }});
    const { GlobalPaths } = await import("@stodex-ai/core/global-paths");
    const { FlockAsync } = await import("@stodex-ai/core/util/flock-async");
    const { SessionIDValue } = await import("@stodex-ai/schema/session-id-value");
    const { Flag } = await import("@stodex-ai/core/flag/values");
    const sessionID = SessionIDValue.create();
    if (SessionIDValue.make(sessionID) !== sessionID) throw new Error("Session identity changed");
    await FlockAsync.withLock("bootstrap:" + sessionID, async () => {
      console.log(JSON.stringify({ state: GlobalPaths.Path.state, config: GlobalPaths.make().config,
        sessionID, client: Flag.STODEX_CLIENT }));
    });
  `], {
    cwd: path.resolve(import.meta.dir, ".."),
    env,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    signal: AbortSignal.timeout(15_000),
  })
  const [code, stdout, stderr] = await Promise.all([
    child.exited, new Response(child.stdout).text(), new Response(child.stderr).text(),
  ])
  expect({ code, stderr }).toEqual({ code: 0, stderr: "" })
  expect(JSON.parse(stdout)).toMatchObject({
    state: path.join(env.XDG_STATE_HOME, "stodex"),
    config: env.STODEX_CONFIG_DIR,
  })
  expect(JSON.parse(stdout).sessionID).toMatch(/^ses_[a-zA-Z0-9]{26}$/)
}, 20_000)

test("legacy services share the bootstrap paths, flags and lock implementation", async () => {
  expect(Global.Path).toBe(GlobalPaths.Path)
  expect(Global.make).toBe(GlobalPaths.make)
  expect(Object.is(Flag, Flags.Flag)).toBe(true)
  expect(Flock.acquire).toBe(FlockAsync.acquire)
  expect(Flock.withLock).toBe(FlockAsync.withLock)
  expect(Flock.setGlobal).toBe(FlockAsync.setGlobal)
  const before = Flag.STODEX_MODELS_PATH
  try {
    Flags.Flag.STODEX_MODELS_PATH = "bootstrap-shared-override"
    expect(Flag.STODEX_MODELS_PATH).toBe("bootstrap-shared-override")
    Flag.STODEX_MODELS_PATH = "legacy-shared-override"
    expect(Flags.Flag.STODEX_MODELS_PATH).toBe("legacy-shared-override")
  } finally {
    Flag.STODEX_MODELS_PATH = before
  }
  const directory = process.env.STODEX_CONFIG_DIR
  try {
    process.env.STODEX_CONFIG_DIR = "bootstrap-config-live"
    expect(Global.make().config).toBe("bootstrap-config-live")
    expect(GlobalPaths.make().config).toBe("bootstrap-config-live")
    expect(Object.getOwnPropertyDescriptor(Flag, "STODEX_CONFIG_DIR")?.get).toBeDefined()
  } finally {
    if (directory === undefined) delete process.env.STODEX_CONFIG_DIR
    else process.env.STODEX_CONFIG_DIR = directory
  }
  await using temporary = await tmpdir()
  const lease = await FlockAsync.acquire("shared-bootstrap-lock", { dir: temporary.path })
  const controller = new AbortController()
  const reason = new Error("cancel the legacy contender")
  const blocked = Flock.acquire("shared-bootstrap-lock", {
    dir: temporary.path, signal: controller.signal, onWait: () => controller.abort(reason),
  })
  try {
    expect(await blocked.catch((error: unknown) => error)).toBe(reason)
  } finally {
    await lease.release()
  }
  await using acquired = await Flock.acquire("shared-bootstrap-lock", { dir: temporary.path })
  expect(acquired.release).toBeFunction()
})

test("bootstrap Session IDs preserve the existing schema boundary and structured errors", () => {
  for (const value of ["ses", "ses_", "session", "ses_ABC-123", "ses\n", "ses\0", "ses_中文"]) {
    expect(SessionIDValue.make(value)).toBe(SessionID.make(value))
  }
  const failure = (call: () => unknown) => {
    try {
      call()
      throw new Error("Expected the Session ID schema to reject input")
    } catch (error) {
      if (!(error instanceof Error)) throw error
      return { name: error.constructor.name, message: error.message }
    }
  }
  for (const value of ["", "SES_abc", "se", "other", undefined, null, 42, {}]) {
    expect(failure(() => SessionIDValue.make(value as string)))
      .toEqual(failure(() => SessionID.make(value as string)))
  }
  const generated = Array.from({ length: 100 }, (_, index) => index % 2 ? SessionID.create() : SessionIDValue.create())
  expect(new Set(generated).size).toBe(generated.length)
  for (const value of generated) expect(SessionID.make(value)).toBe(value)
})
