import { Rpc } from "../../src/util/rpc"

let cancelled = false
Rpc.listen({
  fetch: async (_input: unknown, signal?: AbortSignal) => {
    Rpc.emit("started", true)
    await new Promise<void>(resolve => signal?.addEventListener("abort", () => {
      cancelled = true
      resolve()
    }, { once: true }))
    return { status: 200, headers: {}, body: "late" }
  },
  cancelled: () => cancelled,
})
