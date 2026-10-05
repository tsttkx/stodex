import { describe, expect, test } from "bun:test"
import { WebSocketTransport } from "../../src/mcp/websocket-transport"

function connection() {
  const server = Bun.serve({
    port: 0,
    fetch(request, server) {
      if (server.upgrade(request)) return
      return new Response("Upgrade required", { status: 426 })
    },
    websocket: {
      message(socket, message) {
        socket.send(message)
      },
    },
  })
  const socket = new WebSocket(`ws://127.0.0.1:${server.port}`)
  return {
    socket,
    [Symbol.dispose]() {
      socket.close()
      server.stop(true)
    },
  }
}

function settles<T>(promise: Promise<T>) {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("Transport did not settle")), 1000)
    promise.then(resolve, reject).finally(() => clearTimeout(timer))
  })
}

describe("MCP WebSocket transport", () => {
  test("admits only one start while the socket is connecting", async () => {
    using peer = connection()
    const transport = new WebSocketTransport(peer.socket)
    const results = await Promise.allSettled([transport.start(), transport.start()])
    expect(results[0].status).toBe("fulfilled")
    expect(results[1].status).toBe("rejected")
    if (results[1].status === "rejected") expect(String(results[1].reason)).toContain("only be called once")
    await transport.close()
  })

  test("rejects starting a socket that was already closed", async () => {
    using peer = connection()
    await new Promise<void>((resolve) => peer.socket.addEventListener("open", () => resolve(), { once: true }))
    const closed = new Promise<void>((resolve) =>
      peer.socket.addEventListener("close", () => resolve(), { once: true }),
    )
    peer.socket.close()
    await closed
    const transport = new WebSocketTransport(peer.socket)
    await expect(settles(transport.start())).rejects.toThrow("WebSocket is not open")
  })

  test("sends real JSON-RPC frames and reports peer closure", async () => {
    using peer = connection()
    const transport = new WebSocketTransport(peer.socket)
    const message = Promise.withResolvers<unknown>()
    const closed = Promise.withResolvers<void>()
    transport.onmessage = message.resolve
    transport.onclose = closed.resolve
    await transport.start()
    const request = { jsonrpc: "2.0" as const, id: 1, method: "ping" }
    await transport.send(request)
    expect(await settles(message.promise)).toEqual(request)
    peer.socket.close()
    await settles(closed.promise)
    await expect(transport.send(request)).rejects.toThrow("WebSocket is not open")
  })

  test("reports transport-initiated closure once", async () => {
    using peer = connection()
    const transport = new WebSocketTransport(peer.socket)
    const closed = Promise.withResolvers<void>()
    let count = 0
    transport.onclose = () => {
      count++
      closed.resolve()
    }
    await transport.start()
    await transport.close()
    await settles(closed.promise)
    await transport.close()
    expect(count).toBe(1)
  })

  test("settles start when closed before the handshake completes", async () => {
    using peer = connection()
    const transport = new WebSocketTransport(peer.socket)
    const started = Promise.allSettled([settles(transport.start())])
    await transport.close()
    const [result] = await started
    expect(result.status).toBe("rejected")
    if (result.status === "rejected") expect(String(result.reason)).toMatch(/WebSocket (is not open|error)/)
  })

  test("rejects a failed HTTP upgrade with an Error", async () => {
    const server = Bun.serve({ port: 0, fetch: () => new Response("No upgrade", { status: 403 }) })
    const socket = new WebSocket(`ws://127.0.0.1:${server.port}`)
    const transport = new WebSocketTransport(socket)
    try {
      await expect(settles(transport.start())).rejects.toThrow("WebSocket error")
    } finally {
      await transport.close()
      server.stop(true)
    }
  })

  test("reports invalid frames and continues receiving valid JSON-RPC", async () => {
    using peer = connection()
    const transport = new WebSocketTransport(peer.socket)
    const invalid = Promise.withResolvers<Error>()
    const valid = Promise.withResolvers<unknown>()
    transport.onerror = invalid.resolve
    transport.onmessage = valid.resolve
    await transport.start()
    peer.socket.send("not-json")
    expect(await settles(invalid.promise)).toBeInstanceOf(Error)
    const request = { jsonrpc: "2.0" as const, id: 2, method: "ping" }
    await transport.send(request)
    expect(await settles(valid.promise)).toEqual(request)
    await transport.close()
  })
})
