import { expect, test } from "bun:test"
import { Rpc } from "@/util/rpc"

type TestRpc = {
  fetch: (input: { id: string }) => Promise<string>
}

test("rejects an RPC call when the worker returns an error", async () => {
  const target = rpcTarget((request, reply) => {
    reply({
      type: "rpc.error",
      id: request.id,
      error: { name: "BootstrapError", message: "command list failed" },
    })
  })
  const client = Rpc.client<TestRpc>(target)

  await expect(client.call("fetch", { id: "request" })).rejects.toMatchObject({
    name: "BootstrapError",
    message: "command list failed",
  })
})

test("rejects pending RPC calls when the worker fails", async () => {
  const target = rpcTarget(() => {})
  const client = Rpc.client<TestRpc>(target)
  const result = client.call("fetch", { id: "request" })

  target.onerror?.({ error: new Error("worker stopped"), message: "worker stopped" } as ErrorEvent)

  await expect(result).rejects.toThrow("worker stopped")
})

test("isolates event handler failures from later events", () => {
  const target = rpcTarget(() => {})
  const client = Rpc.client<TestRpc>(target)
  const received: string[] = []
  client.on<string>("global.event", (value) => {
    if (value === "broken") throw new Error("event handler failed")
    received.push(value)
  })

  target.onmessage?.call({} as Worker, new MessageEvent("message", {
    data: JSON.stringify({ type: "rpc.event", event: "global.event", data: "broken" }),
  }))
  target.onmessage?.call({} as Worker, new MessageEvent("message", {
    data: JSON.stringify({ type: "rpc.event", event: "global.event", data: "next" }),
  }))

  expect(received).toEqual(["next"])
})

test("notifies observers when the worker channel fails", () => {
  const target = rpcTarget(() => {})
  const client = Rpc.client<TestRpc>(target)
  const errors: Error[] = []
  client.onError((error) => errors.push(error))

  target.onerror?.({ error: new Error("worker stopped"), message: "worker stopped" } as ErrorEvent)

  expect(errors).toHaveLength(1)
  expect(errors[0]?.message).toBe("worker stopped")
})

function rpcTarget(
  respond: (request: { id: number }, reply: (response: unknown) => void) => void,
) {
  const target: {
    postMessage: (data: string) => void
    onmessage: ((this: Worker, event: MessageEvent<string>) => unknown) | null
    onerror: ((event: ErrorEvent) => unknown) | null
  } = {
    onmessage: null,
    onerror: null,
    postMessage(data) {
      respond(JSON.parse(data), (response) => {
        target.onmessage?.call({} as Worker, new MessageEvent("message", { data: JSON.stringify(response) }))
      })
    },
  }
  return target
}
