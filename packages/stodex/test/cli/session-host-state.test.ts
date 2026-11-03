import { expect, test } from "bun:test"
import { spawn } from "node:child_process"
import { once } from "node:events"
import { chmod, readdir, readFile, stat } from "node:fs/promises"
import path from "node:path"
import { SessionHost } from "../../src/cli/session-host"
import { tmpdir } from "../fixture/fixture"

test("host state replaces complete JSON and leaves no temporary files", async () => {
  await using temp = await tmpdir()
  const file = path.join(temp.path, "session.json")
  await SessionHost.write(file, { hostID: "old" })
  await SessionHost.write(file, { hostID: "new", content: "中".repeat(10_000) })
  expect(JSON.parse(await readFile(file, "utf8"))).toEqual({ hostID: "new", content: "中".repeat(10_000) })
  expect(await readdir(temp.path)).toEqual(["session.json"])
  if (process.platform !== "win32") expect((await stat(file)).mode & 0o777).toBe(0o600)
})

test("concurrent readers observe only complete host records during replacement", async () => {
  await using temp = await tmpdir()
  const file = path.join(temp.path, "session.json")
  const stop = path.join(temp.path, "stop")
  const report = path.join(temp.path, "report.json")
  await SessionHost.write(file, { hostID: "old", content: "old".repeat(10_000) })
  const child = spawn(process.execPath, ["-e", `
    const { existsSync, readFileSync, writeFileSync } = await import("node:fs");
    let reads = 0;
    console.log("ready");
    while (!existsSync(process.env.STODEX_TEST_STOP_FILE)) {
      const record = JSON.parse(readFileSync(process.env.STODEX_TEST_STATE_FILE, "utf8"));
      if (!["old", "中-new"].includes(record.hostID) || record.content !== record.hostID.repeat(10_000)) {
        throw new Error("Observed a partially published host record");
      }
      reads++;
      await Bun.sleep(1);
    }
    writeFileSync(process.env.STODEX_TEST_REPORT_FILE, JSON.stringify({ reads }));
  `], {
    windowsHide: true,
    env: { ...process.env, STODEX_TEST_STATE_FILE: file, STODEX_TEST_STOP_FILE: stop, STODEX_TEST_REPORT_FILE: report },
    stdio: ["ignore", "pipe", "pipe"],
    signal: AbortSignal.timeout(15_000),
  })
  const exited = once(child, "exit")
  try {
    await Promise.race([
      once(child.stdout, "data"),
      exited.then(() => { throw new Error("Reader exited before observing the file") }),
    ])
    for (const hostID of Array.from({ length: 40 }, (_, index) => index % 2 ? "old" : "中-new"))
      await SessionHost.write(file, { hostID, content: hostID.repeat(10_000) })
    await Bun.write(stop, "stop")
    expect((await exited)[0]).toBe(0)
    expect((await Bun.file(report).json()).reads).toBeGreaterThan(0)
    expect((await readdir(temp.path)).filter((name) => name.endsWith(".tmp"))).toEqual([])
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill()
    await exited
  }
}, 20_000)

test.each([undefined, 1n])("failed record serialization or write preserves the previous file and removes its temporary file: %s", async (value) => {
  await using temp = await tmpdir()
  const file = path.join(temp.path, "session.json")
  await SessionHost.write(file, { hostID: "old" })
  await expect(SessionHost.write(file, value)).rejects.toBeInstanceOf(TypeError)
  expect(await Bun.file(file).json()).toEqual({ hostID: "old" })
  expect(await readdir(temp.path)).toEqual(["session.json"])
  await SessionHost.write(file, { hostID: "recovered" })
  expect(await Bun.file(file).json()).toEqual({ hostID: "recovered" })
})

test.skipIf(process.platform !== "win32" && process.getuid?.() === 0)("permission failure preserves the previous registration and leaves no temporary file", async () => {
  await using temp = await tmpdir()
  const file = path.join(temp.path, "session.json")
  await SessionHost.write(file, { hostID: "old" })
  const identity = process.platform === "win32"
    ? (await command(["whoami.exe", "/user", "/fo", "csv", "/nh"])).stdout.match(/S-1-\d+(?:-\d+)+/)?.[0]
    : undefined
  if (process.platform === "win32") {
    expect(identity).toBeDefined()
    expect((await command(["icacls.exe", temp.path, "/deny", `*${identity}:(WD)`])).code).toBe(0)
  }
  if (process.platform !== "win32") await chmod(temp.path, 0o500)
  try {
    await expect(SessionHost.write(file, { hostID: "new" })).rejects.toMatchObject({
      code: expect.stringMatching(/^(EACCES|EPERM)$/),
    })
    expect(await Bun.file(file).json()).toEqual({ hostID: "old" })
    expect(await readdir(temp.path)).toEqual(["session.json"])
  } finally {
    if (process.platform === "win32")
      expect((await command(["icacls.exe", temp.path, "/remove:d", `*${identity}`])).code).toBe(0)
    if (process.platform !== "win32") await chmod(temp.path, 0o700)
  }
  await SessionHost.write(file, { hostID: "recovered" })
  expect(await Bun.file(file).json()).toEqual({ hostID: "recovered" })
}, 15_000)

test.skipIf(process.platform !== "win32").each([false, true])("Windows locked registration preserves old state and retries, released=%s", async (release) => {
  await using temp = await tmpdir()
  const file = path.join(temp.path, "session.json")
  await SessionHost.write(file, { hostID: "old" })
  const child = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command",
    '$file = [IO.File]::Open($env:STODEX_TEST_LOCK_FILE, [IO.FileMode]::Open, [IO.FileAccess]::Read, [IO.FileShare]::Read); try { [Console]::WriteLine("locked"); [Console]::ReadLine() | Out-Null } finally { $file.Dispose() }',
  ], { windowsHide: true, env: { ...process.env, STODEX_TEST_LOCK_FILE: file }, stdio: ["pipe", "pipe", "pipe"], signal: AbortSignal.timeout(15_000) })
  const exited = once(child, "exit")
  try {
    await Promise.race([
      once(child.stdout, "data"),
      exited.then(() => { throw new Error("Lock process exited before acquiring the file") }),
    ])
    const pending = SessionHost.write(file, { hostID: "new" })
    // Hold the real Windows delete-sharing lock across the first retry window.
    if (release) {
      const timer = setTimeout(() => child.stdin.end("\n"), 100)
      try { await pending } finally { clearTimeout(timer) }
    } else {
      await expect(pending).rejects.toMatchObject({ code: "EPERM" })
    }
    expect(JSON.parse(await readFile(file, "utf8"))).toEqual({ hostID: release ? "new" : "old" })
    expect(await readdir(temp.path)).toEqual(["session.json"])
  } finally {
    child.stdin.end("\n")
    await exited
  }
}, 20_000)

async function command(args: string[]) {
  const child = Bun.spawn(args, { stdin: "ignore", stdout: "pipe", stderr: "pipe", signal: AbortSignal.timeout(10_000) })
  const [code, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ])
  return { code, stdout, stderr }
}
