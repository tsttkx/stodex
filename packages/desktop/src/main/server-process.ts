import { execFile, spawn } from "node:child_process"

export function spawnServerProcess(input: {
  executable: string
  args: string[]
  cwd: string
  env: NodeJS.ProcessEnv
  url: string
  password: string
  onStdout?: (message: string) => void
  onStderr?: (message: string) => void
  onExit?: (code: number) => void
}) {
  const child = spawn(input.executable, input.args, {
    cwd: input.cwd,
    env: input.env,
    windowsHide: true,
    stdio: ["pipe", "pipe", "pipe"],
  })
  const exit = Promise.withResolvers<number>()
  const startup = new AbortController()
  let exited = false
  let healthy = false
  let failure: Error | undefined
  let stopping: Promise<void> | undefined
  const finish = (code: number) => {
    if (exited) return
    exited = true
    startup.abort()
    input.onExit?.(code)
    exit.resolve(code)
  }
  child.once("exit", (code) => finish(code ?? 1))
  child.once("error", (error) => {
    failure = error
    finish(1)
  })
  child.stdin.on("error", (error) => input.onStderr?.(error.message))
  child.stdout.on("data", (chunk: Buffer) => input.onStdout?.(chunk.toString("utf8").trimEnd()))
  child.stderr.on("data", (chunk: Buffer) => input.onStderr?.(chunk.toString("utf8").trimEnd()))

  const stop = () => {
    if (stopping) return stopping
    if (exited) return Promise.resolve()
    startup.abort()
    child.stdin.end()
    stopping = new Promise<void>((resolve) => {
      const timeout = setTimeout(() => {
        if (!exited && child.pid) {
          if (process.platform === "win32") {
            execFile("taskkill", ["/PID", String(child.pid), "/T", "/F"], { windowsHide: true }, () => resolve())
            return
          }
          child.kill("SIGKILL")
        }
        resolve()
      }, 6000)
      void exit.promise.then(() => {
        clearTimeout(timeout)
        resolve()
      })
    })
    return stopping
  }

  const gone = exit.promise.then((code) => {
    if (healthy) return
    throw failure ?? new Error(`Sidecar exited before health check passed with code ${code}`)
  })
  const ready = async () => {
    const deadline = Date.now() + 60000
    while (!exited && !startup.signal.aborted && Date.now() < deadline) {
      const available = await checkHealth(input.url, input.password, startup.signal)
      if (exited || startup.signal.aborted) return gone
      if (available) {
        healthy = true
        return
      }
      await new Promise((resolve) => setTimeout(resolve, 100))
    }
    if (exited || startup.signal.aborted) return gone
    throw new Error("Sidecar did not become healthy within 60000ms")
  }
  const wait = Promise.race([ready(), gone]).catch((error) => {
    void stop()
    throw error
  })
  return { pid: child.pid, listener: { stop }, health: { wait } }
}

export async function checkHealth(url: string, password?: string | null, cancel?: AbortSignal): Promise<boolean> {
  if (!URL.canParse("/global/health", url)) return false
  const target = new URL("/global/health", url)
  if (target.protocol !== "http:" || target.hostname !== "127.0.0.1" || target.username || target.password) return false
  const headers = new Headers()
  if (password) headers.set("authorization", `Basic ${Buffer.from(`stodex:${password}`).toString("base64")}`)
  // A busy port can return a successful HTML page or a redirect while the
  // owned service is still starting. Neither is the authenticated health API.
  const timeout = AbortSignal.timeout(3000)
  const signal = cancel ? AbortSignal.any([cancel, timeout]) : timeout
  return fetch(target, { headers, signal, redirect: "error" })
    .then(async (response) => {
      if (!response.ok || !response.headers.get("content-type")?.toLowerCase().includes("application/json")) {
        await response.body?.cancel()
        return false
      }
      const data: unknown = await response.json()
      return !!data && typeof data === "object" && "healthy" in data && data.healthy === true
    })
    .catch(() => false)
}
