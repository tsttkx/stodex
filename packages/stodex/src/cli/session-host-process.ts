export async function alive(pid: number) {
  if (!Number.isSafeInteger(pid) || pid <= 0) throw new Error("Invalid Session host PID")
  if (process.platform === "win32") {
    const { SessionHostWindows } = await import("./session-host-windows")
    return SessionHostWindows.startedAt(pid) !== undefined
  }
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    // Access denied does not prove that an owner has exited.
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return false
    throw error
  }
}

/** OS creation time, not the later time at which the host published its listener. */
export async function startedAt(pid: number) {
  if (process.platform !== "win32") {
    await alive(pid)
    return
  }
  const { SessionHostWindows } = await import("./session-host-windows")
  return SessionHostWindows.startedAt(pid)
}

export async function matches(record: { pid: number; startedAt: number; processStartedAt?: number }) {
  // This fix uses the Windows kernel identity without adding a process-inspection
  // command dependency to hosts on other platforms.
  if (process.platform !== "win32") return alive(record.pid)
  const current = await startedAt(record.pid)
  if (current === undefined) return false
  // Old registrations predate processStartedAt. A process born after publication
  // cannot be that host, even when Windows has recycled its PID.
  return record.processStartedAt === undefined ? current <= record.startedAt : current === record.processStartedAt
}

export async function signal(
  record: { pid: number; startedAt: number; processStartedAt?: number },
  signal: "SIGTERM" | "SIGKILL",
) {
  if (process.platform === "win32") {
    const { SessionHostWindows } = await import("./session-host-windows")
    SessionHostWindows.signal(record)
    return
  }
  if (!await alive(record.pid)) return
  try {
    process.kill(record.pid, signal)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error
  }
}

export * as SessionHostProcess from "./session-host-process"
