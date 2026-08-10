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
