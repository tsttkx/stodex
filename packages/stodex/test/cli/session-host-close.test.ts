import { expect, test } from "bun:test"
import { spawn } from "node:child_process"
import { once } from "node:events"
import { mkdir } from "node:fs/promises"
import path from "node:path"
import { Effect } from "effect"
import { SessionSchema } from "@stodex-ai/core/session/schema"
import { SessionHost } from "../../src/cli/session-host"
import { SessionHostProcess } from "../../src/cli/session-host-process"
import { tmpdir } from "../fixture/fixture"
import { isolatedEnv } from "../lib/cli-process"

// This fixture owns a real HTTP server and process. No production host or database is used.
async function start(directory: string) {
  const sessionID = SessionSchema.ID.create()
  const hostID = crypto.randomUUID()
  const control = path.join(directory, "control.json")
  const requests = path.join(directory, "requests.jsonl")
  const state = { health: true, close: "success", result: true, status: 400, session: 404, missing: true }
  await Bun.write(control, JSON.stringify(state))
  await Bun.write(requests, "")
  const child = spawn(process.execPath, ["-e", `
    const { appendFile } = await import("node:fs/promises");
    const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
      const route = new URL(request.url).pathname;
      await appendFile(process.env.STODEX_TEST_REQUESTS, JSON.stringify({ route, method: request.method }) + "\\n");
      const initial = await Bun.file(process.env.STODEX_TEST_CONTROL).json();
      if (route === "/api/health") return initial.health ? Response.json({healthy:true}) : new Response("busy", {status:503});
      if (route.endsWith("/status")) return new Response("status unavailable", {status:initial.status});
      if (route === ${JSON.stringify(`/api/session/${sessionID}`)}) return Response.json(
        initial.missing ? {_tag:"SessionNotFoundError",sessionID:${JSON.stringify(sessionID)},message:"Session not found"} : {},
        {status:initial.session}
      );
      while ((await Bun.file(process.env.STODEX_TEST_CONTROL).json()).close === "wait") await Bun.sleep(10);
      const latest = await Bun.file(process.env.STODEX_TEST_CONTROL).json();
      if (latest.close === "failure") return new Response("members still settling", {status:503});
      if (latest.close === "redirect") return Response.redirect(server.url.origin + "/redirected", 307);
      if (latest.close === "invalid") return Response.json({});
      if (latest.close === "missingRoute") return new Response("unknown route", {status:404});
      return Response.json({data:latest.result});
    }});
    console.log(server.url.origin);
  `], {
    cwd: directory,
    env: { ...process.env, STODEX_TEST_CONTROL: control, STODEX_TEST_REQUESTS: requests },
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"],
  })
  const exited = once(child, "exit")
  const ready = await Promise.race([
    once(child.stdout, "data").then(([chunk]) => String(chunk).trim()),
    exited.then(() => { throw new Error("Test host exited before listening") }),
  ])
  const registration = path.join(directory, "agent-hosts", `${sessionID}.json`)
  const secret = path.join(directory, "agent-hosts", `${sessionID}.secret`)
  const record = {
    schemaVersion: 1,
    sessionID,
    hostID,
    pid: child.pid!,
    url: ready,
    directory,
    version: "test",
    background: false, idleClose: true,
    startedAt: Date.now(),
  }
  await mkdir(path.dirname(registration))
  await SessionHost.write(registration, record)
  await SessionHost.write(secret, { hostID, password: "test" })
  return {
    record,
    registration,
    secret,
    exited,
    manager: SessionHost.manager({ stateDirectory: directory }),
    async configure(values: Partial<typeof state>) {
      Object.assign(state, values)
      await SessionHost.write(control, state)
    },
    async requests() {
      const text = await Bun.file(requests).text()
      return text.slice(0, text.lastIndexOf("\n") + 1).split("\n").filter(Boolean)
        .map((line) => JSON.parse(line) as { route: string; method: string })
    },
    async [Symbol.asyncDispose]() {
      if (child.exitCode === null && child.signalCode === null) child.kill()
      await exited
    },
  }
}

test("deleted session hosts retire only after the full idle grace period", async () => {
  await using temp = await tmpdir()
  await using host = await start(temp.path)
  const now = Date.now()
  for (let minute = 0; minute < 5; minute++)
    expect(await Effect.runPromise(host.manager.collectIdle(host.record.sessionID, now + minute * 60_000))).toBe(false)
  expect(await Effect.runPromise(host.manager.collectIdle(host.record.sessionID, now + 5 * 60_000))).toBe(true)
  await host.exited
  expect(await Bun.file(host.registration).exists()).toBe(false)
}, 20_000)

test.each(["attached", "existing", "transient", "unverified"] as const)(
  "deleted-session retirement resets its clock for %s hosts",
  async scenario => {
    await using temp = await tmpdir()
    await using host = await start(temp.path)
    const now = Date.now()
    const collect = (minute: number) => Effect.runPromise(host.manager.collectIdle(host.record.sessionID, now + minute * 60_000))
    for (let minute = 0; minute < 4; minute++) expect(await collect(minute)).toBe(false)
    const lease = scenario === "attached" ? await SessionHost.attach(host.record.sessionID, { stateDirectory: temp.path }) : undefined
    if (scenario === "existing") await host.configure({ session: 200 })
    if (scenario === "transient") await host.configure({ status: 503 })
    if (scenario === "unverified") await host.configure({ missing: false })
    for (let minute = 4; minute < 10; minute++) expect(await collect(minute)).toBe(false)
    await lease?.release()
    await host.configure({ status: 400, session: 404, missing: true })
    for (let minute = 10; minute < 14; minute++) expect(await collect(minute)).toBe(false)
    expect(await collect(14)).toBe(scenario === "attached")
    if (scenario !== "attached") expect(await collect(15)).toBe(true)
    await host.exited
    expect(await Bun.file(host.registration).exists()).toBe(false)
  }, 20_000,
)

async function waitFor(input: () => Promise<boolean>) {
  const deadline = Date.now() + 5000
  while (!(await input())) {
    if (Date.now() > deadline) throw new Error("Test host did not reach the expected lifecycle boundary")
    await Bun.sleep(10)
  }
}

test.skipIf(process.platform !== "win32")("process creation identity stays stable across repeated native queries and garbage collection", async () => {
  await using temp = await tmpdir()
  await using host = await start(temp.path)
  const created = await SessionHostProcess.startedAt(host.record.pid)
  // Compare the same kernel timestamp through .NET. Date.now() can lead the
  // process creation clock by several milliseconds even before spawn returns.
  const query = Bun.spawn(["powershell.exe", "-NoProfile", "-NonInteractive", "-Command",
    `([DateTimeOffset](Get-Process -Id ${host.record.pid}).StartTime).ToUnixTimeMilliseconds()`],
    { stdout: "pipe", stderr: "pipe", windowsHide: true })
  const output = await new Response(query.stdout).text()
  expect(await query.exited, await new Response(query.stderr).text()).toBe(0)
  expect(created).toBe(Number(output.trim()))
  for (let count = 0; count < 20; count++) {
    Bun.gc(true)
    expect(await SessionHostProcess.startedAt(host.record.pid)).toBe(created)
  }
}, 20_000)

test.skipIf(process.platform !== "win32").each(["stop", "stopIfUnattached", "share", "find", "signal"] as const)("a recycled PID cannot own a legacy host: %s", async (operation) => {
  await using temp = await tmpdir()
  await using host = await start(temp.path)
  // The real child was born after this old registration. Its PID has been reused.
  await SessionHost.write(host.registration, { ...host.record, startedAt: 1 })
  await host.configure({ health: false })
  const options = { stateDirectory: temp.path }
  if (operation === "stop") await Effect.runPromise(host.manager.stop(host.record.sessionID))
  if (operation === "stopIfUnattached") await Effect.runPromise(host.manager.stopIfUnattached(host.record.sessionID, host.record.hostID))
  if (operation === "share") await expect(SessionHost.share(host.record.sessionID, options)).rejects.toThrow("unavailable")
  if (operation === "find") expect(await SessionHost.find(host.record.sessionID, options)).toBeUndefined()
  if (operation === "signal") await SessionHostProcess.signal({ ...host.record, startedAt: 1 }, "SIGKILL")
  expect(() => process.kill(host.record.pid, 0)).not.toThrow()
  expect((await host.requests()).every(item => item.route === "/api/health")).toBe(true)
  expect((await Bun.file(host.registration).json()).closing).toBeUndefined()
}, 20_000)

test.skipIf(process.platform !== "win32")("a busy real owner remains protected while a mismatched creation time does not", async () => {
  await using temp = await tmpdir()
  await using host = await start(temp.path)
  await host.configure({ health: false })
  const processStartedAt = await SessionHostProcess.startedAt(host.record.pid)
  expect(processStartedAt).toBeGreaterThan(0)
  await SessionHost.write(host.registration, { ...host.record, processStartedAt })
  await expect(Effect.runPromise(host.manager.ensure({ sessionID: host.record.sessionID, directory: temp.path })))
    .rejects.toThrow("alive but unavailable")
  await SessionHost.write(host.registration, { ...host.record, processStartedAt: processStartedAt! - 60_000 })
  await Effect.runPromise(host.manager.stop(host.record.sessionID))
  expect(() => process.kill(host.record.pid, 0)).not.toThrow()
  expect((await host.requests()).every(item => item.route === "/api/health")).toBe(true)
  await SessionHost.write(host.registration, { ...host.record, processStartedAt })
  await Effect.runPromise(host.manager.stop(host.record.sessionID))
  await host.exited
  expect(await Bun.file(host.registration).exists()).toBe(false)
}, 20_000)

test.each([false, true])("last terminal detaches and honors the conditional runtime close result=%s", async (result) => {
  await using temp = await tmpdir()
  await using host = await start(temp.path)
  await host.configure({ health: false, result })
  await Effect.runPromise(host.manager.stopIfUnattached(host.record.sessionID, host.record.hostID))
  if (!result) {
    expect((await Bun.file(host.registration).json()).closing).toBe(false)
    expect(await SessionHostProcess.matches(host.record)).toBe(true)
    await host.configure({ result: true })
    await Effect.runPromise(host.manager.stopIfUnattached(host.record.sessionID, host.record.hostID))
  }
  await host.exited
  expect((await host.requests()).slice(-1)).toEqual([{ route: `/api/session/${host.record.sessionID}/runtime/close`, method: "POST" }])
  expect(await Bun.file(host.registration).exists()).toBe(false)
  expect(await Bun.file(host.secret).exists()).toBe(false)
}, 20_000)

test.each(["shared", "background", "replaced"] as const)("unavailable host is preserved before health probing: %s", async (kind) => {
  await using temp = await tmpdir()
  await using host = await start(temp.path)
  const lease = kind === "shared"
    ? await SessionHost.attach(host.record.sessionID, { stateDirectory: temp.path }, host.record.hostID)
    : undefined
  try {
    if (kind !== "shared")
      await SessionHost.write(host.registration, {
        ...host.record,
        ...(kind === "background" ? { background: true } : { hostID: "replacement" }),
      })
    await host.configure({ health: false })
    const before = await host.requests()
    await Effect.runPromise(host.manager.stopIfUnattached(host.record.sessionID, host.record.hostID))
    expect(await host.requests()).toEqual(before)
    expect(() => process.kill(host.record.pid, 0)).not.toThrow()
    expect((await Bun.file(host.registration).json()).closing).toBeUndefined()
  } finally {
    await lease?.release()
  }
}, 20_000)

test.each(["failure", "redirect", "invalid", "missingRoute"])("actual close %s retains the owner and permits retry without signalling", async (close) => {
  await using temp = await tmpdir()
  await using host = await start(temp.path)
  await host.configure({ health: false, close })
  await expect(Effect.runPromise(host.manager.stopIfUnattached(host.record.sessionID, host.record.hostID))).rejects.toThrow()
  expect(() => process.kill(host.record.pid, 0)).not.toThrow()
  expect((await Bun.file(host.registration).json()).closing).toBe(true)
  expect((await Bun.file(host.registration).json()).runtimeSettledAt).toBeUndefined()
  expect((await host.requests()).every((item) => item.route.endsWith("/runtime/close"))).toBe(true)
  await host.configure({ close: "success", result: true })
  await Effect.runPromise(host.manager.stopIfUnattached(host.record.sessionID, host.record.hostID))
  await host.exited
  expect((await host.requests()).filter((item) => item.route.endsWith("/runtime/close"))).toHaveLength(2)
}, 20_000)

test.skipIf(process.platform !== "win32")("concurrent resumes recover one settled host whose transport never exits", async () => {
  await using temp = await tmpdir()
  await using host = await start(temp.path)
  await host.configure({ health: false })
  const input = { sessionID: host.record.sessionID, directory: temp.path }
  const launches: string[] = []
  const options = {
    stateDirectory: temp.path,
    env: isolatedEnv(temp.path, "{}"),
    onSpawn: (input: { hostID: string }) => launches.push(input.hostID),
  }
  const first = SessionHost.manager(options)
  const second = SessionHost.manager(options)
  await SessionHost.write(host.registration, {
    ...host.record, closing: true, runtimeSettledAt: Date.now(),
    processStartedAt: await SessionHostProcess.startedAt(host.record.pid),
  })
  try {
    const connections = await Promise.all([Effect.runPromise(first.ensure(input)), Effect.runPromise(second.ensure(input))])
    await host.exited
    expect(launches).toEqual([connections[0].hostID])
    expect(connections[1].hostID).toBe(connections[0].hostID)
    expect(connections[0].hostID).not.toBe(host.record.hostID)
    expect((await fetch(connections[0].url + "/api/health", { headers: connections[0].headers })).ok).toBe(true)
  } finally {
    await Effect.runPromise(first.stop(input.sessionID))
  }
}, 90_000)

test.skipIf(process.platform !== "win32").each(["attached", "background", "shared", "unconfirmed"] as const)(
  "resume preserves a closing %s owner even when health fails", async kind => {
    await using temp = await tmpdir()
    await using host = await start(temp.path)
    const lease = kind === "attached" ? await SessionHost.attach(host.record.sessionID, { stateDirectory: temp.path }) : undefined
    try {
      await host.configure({ health: false })
      await SessionHost.write(host.registration, {
        ...host.record, closing: true, shared: kind === "shared", background: kind === "background",
        runtimeSettledAt: kind === "unconfirmed" ? undefined : Date.now() - 10_000,
        processStartedAt: await SessionHostProcess.startedAt(host.record.pid),
      })
      await expect(Effect.runPromise(host.manager.ensure({ sessionID: host.record.sessionID, directory: temp.path })))
        .rejects.toThrow("alive but unavailable")
      expect(await SessionHostProcess.matches(host.record)).toBe(true)
      expect((await Bun.file(host.registration).json()).hostID).toBe(host.record.hostID)
    } finally {
      await lease?.release()
    }
  }, 20_000,
)

test("overlapping close requests share settlement and an exited owner can be closed again", async () => {
  await using temp = await tmpdir()
  await using host = await start(temp.path)
  await host.configure({ health: false, close: "wait" })
  const first = Effect.runPromise(host.manager.stopIfUnattached(host.record.sessionID, host.record.hostID))
  await waitFor(async () => (await host.requests()).some((item) => item.route.endsWith("/runtime/close")))
  const second = Effect.runPromise(host.manager.stop(host.record.sessionID))
  // Admission must remain usable while the first close request is waiting for its runtime.
  await expect(Effect.runPromise(host.manager.ensure({ sessionID: host.record.sessionID, directory: temp.path }))).rejects.toThrow()
  await host.configure({ close: "success" })
  await Promise.all([first, second])
  await host.exited
  expect((await host.requests()).filter((item) => item.route.endsWith("/runtime/close"))).toHaveLength(1)
  await Effect.runPromise(host.manager.stopIfUnattached(host.record.sessionID, host.record.hostID))
  await SessionHost.write(host.registration, { ...host.record, closing: true })
  const before = await host.requests()
  await Effect.runPromise(host.manager.stopIfUnattached(host.record.sessionID, host.record.hostID))
  expect(await host.requests()).toEqual(before)
}, 20_000)

test("independent closers cannot signal or remove a replacement owner", async () => {
  await using temp = await tmpdir()
  await using host = await start(temp.path)
  await host.configure({ health: false, close: "wait" })
  const first = Effect.runPromise(host.manager.stop(host.record.sessionID)).catch((error: unknown) => error)
  const second = Effect.runPromise(SessionHost.manager({ stateDirectory: temp.path }).stop(host.record.sessionID))
    .catch((error: unknown) => error)
  await waitFor(async () => (await host.requests()).filter((item) => item.route.endsWith("/runtime/close")).length === 2)
  await SessionHost.write(host.registration, { ...host.record, hostID: "replacement" })
  await SessionHost.write(host.secret, { hostID: "replacement", password: "replacement" })
  await host.configure({ close: "success" })
  expect(await first).toMatchObject({ message: "Session host ownership changed" })
  expect(await second).toMatchObject({ message: "Session host ownership changed" })
  expect(() => process.kill(host.record.pid, 0)).not.toThrow()
  expect((await Bun.file(host.registration).json()).hostID).toBe("replacement")
  expect((await Bun.file(host.secret).json()).hostID).toBe("replacement")
}, 20_000)
