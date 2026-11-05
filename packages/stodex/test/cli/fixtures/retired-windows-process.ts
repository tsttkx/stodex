import { dlopen, ptr, type Pointer } from "bun:ffi"

/** Keep a real exited process object alive, as an external Windows handle can. */
export async function retiredWindowsProcess() {
  const kernel = dlopen("kernel32.dll", {
    OpenProcess: { args: ["u32", "i32", "u32"], returns: "u64" },
    CloseHandle: { args: ["u64"], returns: "i32" },
    LocalFree: { args: ["ptr"], returns: "ptr" },
  })
  const security = dlopen("advapi32.dll", {
    ConvertStringSecurityDescriptorToSecurityDescriptorW: { args: ["ptr", "u32", "ptr", "ptr"], returns: "i32" },
    SetKernelObjectSecurity: { args: ["u64", "u32", "ptr"], returns: "i32" },
  })
  const child = Bun.spawn([process.execPath, "-e", 'console.log("ready"); await Bun.stdin.text()'], {
    stdin: "pipe", stdout: "pipe", stderr: "pipe", windowsHide: true,
  })
  await child.stdout.getReader().read()
  const handle = kernel.symbols.OpenProcess(0x41000, 0, child.pid)
  child.stdin.end()
  await child.exited
  if (!handle) {
    security.close()
    kernel.close()
    throw new Error("Could not retain the test process handle")
  }
  // Deny reopening only this exited, test-owned object. Its retained PID now
  // produces the same EPERM as the stale production registration.
  const descriptor = new BigUint64Array(1)
  const protectedProcess = security.symbols.ConvertStringSecurityDescriptorToSecurityDescriptorW(
    ptr(Buffer.from("D:(D;;GA;;;WD)\0", "utf16le")), 1, ptr(descriptor), null,
  ) && security.symbols.SetKernelObjectSecurity(handle, 4, Number(descriptor[0]) as Pointer)
  if (descriptor[0]) kernel.symbols.LocalFree(Number(descriptor[0]) as Pointer)
  security.close()
  if (!protectedProcess) {
    kernel.symbols.CloseHandle(handle)
    kernel.close()
    throw new Error("Could not protect the exited test process")
  }
  return {
    pid: child.pid,
    [Symbol.dispose]() {
      kernel.symbols.CloseHandle(handle)
      kernel.close()
    },
  }
}
