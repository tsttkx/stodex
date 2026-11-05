import { expect, test } from "bun:test"
import { SessionHostProcess } from "../../src/cli/session-host-process"

test.skipIf(process.platform !== "win32")("an exited Windows process with a retained handle cannot own a session", async () => {
  const { retiredWindowsProcess } = await import("./fixtures/retired-windows-process")
  using retired = await retiredWindowsProcess()
  expect(() => process.kill(retired.pid, 0)).toThrow("EPERM")
  const record = { pid: retired.pid, startedAt: Date.now() }
  expect(await SessionHostProcess.alive(retired.pid)).toBe(false)
  expect(await SessionHostProcess.startedAt(retired.pid)).toBeUndefined()
  expect(await SessionHostProcess.matches(record)).toBe(false)
  await SessionHostProcess.signal(record, "SIGTERM")
})

test("a live process is detected and invalid process IDs are rejected", async () => {
  expect(await SessionHostProcess.alive(process.pid)).toBe(true)
  for (const pid of [0, -1, NaN, 1.5])
    await expect(SessionHostProcess.alive(pid)).rejects.toThrow("Invalid Session host PID")
})

test.skipIf(process.platform !== "win32")("an inaccessible live Windows system process remains protected", async () => {
  await expect(SessionHostProcess.startedAt(4)).rejects.toThrow("Cannot open the Session host process")
})
