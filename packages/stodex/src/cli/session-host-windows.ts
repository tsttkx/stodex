import { dlopen, ptr } from "bun:ffi"

// HANDLE is an integer, not a Bun FFI pointer. Keep the library alive with its bindings.
const kernel = dlopen("kernel32.dll", {
  OpenProcess: { args: ["u32", "i32", "u32"], returns: "u64" },
  GetProcessTimes: { args: ["u64", "ptr", "ptr", "ptr", "ptr"], returns: "i32" },
  GetExitCodeProcess: { args: ["u64", "ptr"], returns: "i32" },
  TerminateProcess: { args: ["u64", "u32"], returns: "i32" },
  CloseHandle: { args: ["u64"], returns: "i32" },
  GetLastError: { args: [], returns: "u32" },
})

type Handle = ReturnType<typeof kernel.symbols.OpenProcess>

export function startedAt(pid: number) {
  return withProcess(pid, false, creationTime)
}

export function signal(record: { pid: number; startedAt: number; processStartedAt?: number }) {
  withProcess(record.pid, true, (handle) => {
    const created = creationTime(handle)
    if (record.processStartedAt === undefined ? created > record.startedAt : created !== record.processStartedAt) return
    // The same kernel handle identifies the checked process even if its PID is
    // recycled between checking creation time and terminating it.
    if (!kernel.symbols.TerminateProcess(handle, 1)) {
      const code = kernel.symbols.GetLastError()
      const exit = new Uint32Array(1)
      if (!kernel.symbols.GetExitCodeProcess(handle, ptr(exit)) || exit[0] === 259)
        throw new Error(`Cannot stop the Session host process (${code})`)
    }
  })
}

function withProcess<A>(pid: number, terminate: boolean, run: (handle: Handle) => A) {
  // PROCESS_QUERY_LIMITED_INFORMATION, plus PROCESS_TERMINATE only when signalling.
  const handle = kernel.symbols.OpenProcess(0x1000 | (terminate ? 0x0001 : 0), 0, pid)
  if (!handle) {
    const code = kernel.symbols.GetLastError()
    if (code === 87) return // ERROR_INVALID_PARAMETER: the PID no longer exists.
    throw new Error(`Cannot open the Session host process (${code})`)
  }
  try {
    return run(handle)
  } finally {
    kernel.symbols.CloseHandle(handle)
  }
}

function creationTime(handle: Handle) {
  const created = new BigUint64Array(1)
  const exited = new BigUint64Array(1)
  const system = new BigUint64Array(1)
  const user = new BigUint64Array(1)
  if (!kernel.symbols.GetProcessTimes(handle, ptr(created), ptr(exited), ptr(system), ptr(user)))
    throw new Error(`Cannot verify the Session host process creation time (${kernel.symbols.GetLastError()})`)
  const time = Number(created[0]! / 10_000n - 11_644_473_600_000n)
  if (time <= 0) throw new Error("Invalid Session host process creation time")
  return time
}

export * as SessionHostWindows from "./session-host-windows"
