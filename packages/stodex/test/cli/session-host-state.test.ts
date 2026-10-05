import { expect, test } from "bun:test"
import { spawn } from "node:child_process"
import { once } from "node:events"
import { readdir, readFile } from "node:fs/promises"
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
})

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
