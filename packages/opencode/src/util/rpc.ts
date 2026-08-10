type Definition = {
  [method: string]: (input: any) => any
}

export function listen(rpc: Definition) {
  onmessage = (evt) => {
    const parsed = JSON.parse(evt.data)
    if (parsed.type !== "rpc.request") return
    Promise.resolve()
      .then(() => rpc[parsed.method](parsed.input))
      .then((result) => postMessage(JSON.stringify({ type: "rpc.result", result, id: parsed.id })))
      .catch((error) => postMessage(JSON.stringify({ type: "rpc.error", error: serializeError(error), id: parsed.id })))
  }
}

export function emit(event: string, data: unknown) {
  postMessage(JSON.stringify({ type: "rpc.event", event, data }))
}

export function client<T extends Definition>(target: {
  postMessage: (data: string) => void | null
  onmessage: ((this: Worker, ev: MessageEvent<any>) => any) | null
  onerror?: ((event: ErrorEvent) => unknown) | null
}) {
  const pending = new Map<number, { resolve: (result: any) => void; reject: (error: Error) => void }>()
  const listeners = new Map<string, Set<(data: any) => void>>()
  let id = 0
  target.onmessage = async (evt) => {
    const parsed = JSON.parse(evt.data)
    if (parsed.type === "rpc.result") {
      const request = pending.get(parsed.id)
      if (request) {
        request.resolve(parsed.result)
        pending.delete(parsed.id)
      }
    }
    if (parsed.type === "rpc.error") {
      const request = pending.get(parsed.id)
      if (request) {
        request.reject(deserializeError(parsed.error))
        pending.delete(parsed.id)
      }
    }
    if (parsed.type === "rpc.event") {
      const handlers = listeners.get(parsed.event)
      if (handlers) {
        for (const handler of handlers) {
          handler(parsed.data)
        }
      }
    }
  }
  if ("onerror" in target) {
    target.onerror = (event) => {
      const error = event.error instanceof Error ? event.error : new Error(event.message || "RPC worker failed")
      pending.forEach((request) => request.reject(error))
      pending.clear()
    }
  }
  return {
    call<Method extends keyof T>(method: Method, input: Parameters<T[Method]>[0]): Promise<ReturnType<T[Method]>> {
      const requestId = id++
      return new Promise((resolve, reject) => {
        pending.set(requestId, { resolve, reject })
        target.postMessage(JSON.stringify({ type: "rpc.request", method, input, id: requestId }))
      })
    },
    on<Data>(event: string, handler: (data: Data) => void) {
      let handlers = listeners.get(event)
      if (!handlers) {
        handlers = new Set()
        listeners.set(event, handlers)
      }
      handlers.add(handler)
      return () => {
        handlers!.delete(handler)
      }
    },
  }
}

function serializeError(error: unknown) {
  if (error instanceof Error) return { name: error.name, message: error.message, stack: error.stack }
  return { name: "Error", message: String(error) }
}

function deserializeError(value: { name?: string; message?: string; stack?: string }) {
  const error = new Error(value.message ?? "RPC request failed")
  error.name = value.name ?? "Error"
  if (value.stack) error.stack = value.stack
  return error
}

export * as Rpc from "./rpc"
