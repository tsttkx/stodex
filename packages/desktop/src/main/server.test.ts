import { expect, mock, test } from "bun:test"
import { EventEmitter } from "node:events"

class Sidecar extends EventEmitter {
  stdout = new EventEmitter()
  stderr = new EventEmitter()
  exitOnReady = false
  postMessage(message: { type: string }) {
    if (message.type === "start")
      queueMicrotask(() => {
        this.emit("message", { type: "ready" })
        if (this.exitOnReady) this.kill()
      })
    if (message.type === "stop") this.kill()
  }
  kill() {
    this.emit("exit", 1)
    return true
  }
}

const child = new Sidecar()
// Electron's utility process is unavailable in Bun; retain the real health HTTP request and polling.
mock.module("electron", () => ({
  app: Object.assign(new EventEmitter(), { isPackaged: true }),
  utilityProcess: { fork: () => child },
}))
mock.module("./logging", () => ({ getLogger: () => ({ log() {} }) }))
mock.module("./store", () => ({
  getStore: () => {
    throw new Error("Unexpected store access")
  },
}))
const { spawnLocalServer } = await import("./server")

test("stops local health requests when the sidecar exits before becoming healthy", async () => {
  let requests = 0
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch() {
      requests++
      child.kill()
      return new Response("Starting", { status: 503 })
    },
  })
  try {
    const started = await spawnLocalServer("127.0.0.1", server.port!, "test-password", { userDataPath: "unused" })
    await expect(started.health.wait).rejects.toThrow("Sidecar exited before health check passed")
    // Cover two polling intervals after exit; no further request may escape.
    await Bun.sleep(250)
    expect(requests).toBe(1)
    await started.listener.stop()
  } finally {
    server.stop(true)
    child.removeAllListeners()
  }
})

test("accepts a healthy local sidecar and stops it after readiness", async () => {
  const requests: string[] = []
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      requests.push(request.headers.get("authorization") ?? "")
      return Response.json({ healthy: true })
    },
  })
  try {
    const started = await spawnLocalServer("127.0.0.1", server.port!, "test-password", { userDataPath: "unused" })
    await started.health.wait
    expect(requests).toEqual([`Basic ${Buffer.from("opencode:test-password").toString("base64")}`])
    await started.listener.stop()
  } finally {
    server.stop(true)
    child.removeAllListeners()
  }
})

test("rejects readiness when the sidecar exits immediately after its ready message", async () => {
  child.exitOnReady = true
  try {
    const started = await spawnLocalServer("127.0.0.1", 1, "test-password", { userDataPath: "unused" })
    await expect(started.health.wait).rejects.toThrow("Sidecar exited before health check passed")
    await started.listener.stop()
  } finally {
    child.exitOnReady = false
    child.removeAllListeners()
  }
})
