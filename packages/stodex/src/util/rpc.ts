type Definition = {
  [method: string]: (input: any, signal?: AbortSignal) => any
}

export function listen(rpc: Definition) {
  const active = new Map<number, AbortController>()
  onmessage = (evt) => {
    const parsed = JSON.parse(evt.data)
    if (parsed.type === "rpc.cancel") {
      active.get(parsed.id)?.abort()
      active.delete(parsed.id)
      return
    }
    if (parsed.type !== "rpc.request") return
    const controller = new AbortController()
    active.set(parsed.id, controller)
    Promise.resolve()
      .then(() => rpc[parsed.method](parsed.input, controller.signal))
      .then((result) => {
        if (!controller.signal.aborted) postMessage(JSON.stringify({ type: "rpc.result", result, id: parsed.id }))
      })
      .catch((error) => {
        if (!controller.signal.aborted) postMessage(JSON.stringify({ type: "rpc.error", error: serializeError(error), id: parsed.id }))
      })
      .finally(() => active.delete(parsed.id))
  }
}

export function emit(event: string, data: unknown) {
  try {
    postMessage(JSON.stringify({ type: "rpc.event", event, data }))
  } catch {
    // A malformed or non-serializable event must not terminate the worker.
  }
}

export function client<T extends Definition>(target: {
  postMessage: (data: string) => void | null
  onmessage: ((this: Worker, ev: MessageEvent<any>) => any) | null
  onerror?: ((event: ErrorEvent) => unknown) | null
}) {
  const pending = new Map<number, { resolve: (result: any) => void; reject: (error: Error) => void }>()
  const listeners = new Map<string, Set<(data: any) => void>>()
  const errorListeners = new Set<(error: Error) => void>()
  let id = 0
  const notifyError = (value: unknown) => {
    const error = value instanceof Error ? value : new Error(String(value))
    for (const handler of errorListeners) {
      try {
        handler(error)
      } catch {
        // Error observers are advisory and must not break RPC dispatch.
      }
    }
  }
  const failPending = (value: unknown) => {
    const error = value instanceof Error ? value : new Error(String(value))
    pending.forEach((request) => request.reject(error))
    pending.clear()
    notifyError(error)
  }
  target.onmessage = (evt) => {
    try {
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
      if (parsed.type !== "rpc.event") return
      const handlers = listeners.get(parsed.event)
      if (!handlers) return
      for (const handler of [...handlers]) {
        try {
          handler(parsed.data)
        } catch (error) {
          notifyError(error)
        }
      }
    } catch (error) {
      failPending(error)
    }
  }
  if ("onerror" in target) {
    target.onerror = (event) => {
      const error = event.error instanceof Error ? event.error : new Error(event.message || "RPC worker failed")
      failPending(error)
    }
  }
  return {
    call<Method extends keyof T>(method: Method, input: Parameters<T[Method]>[0], signal?: AbortSignal): Promise<ReturnType<T[Method]>> {
      if (signal?.aborted) return Promise.reject(signal.reason)
      const requestId = id++
      return new Promise((resolve, reject) => {
        const abort = () => {
          pending.delete(requestId)
          reject(signal?.reason)
          try {
            target.postMessage(JSON.stringify({ type: "rpc.cancel", id: requestId }))
          } catch {
            // A closed worker already cannot retain or execute this request.
          }
        }
        signal?.addEventListener("abort", abort, { once: true })
        pending.set(requestId, {
          resolve: (result) => {
            signal?.removeEventListener("abort", abort)
            resolve(result)
          },
          reject: (error) => {
            signal?.removeEventListener("abort", abort)
            reject(error)
          },
        })
        try {
          target.postMessage(JSON.stringify({ type: "rpc.request", method, input, id: requestId }))
        } catch (error) {
          pending.delete(requestId)
          signal?.removeEventListener("abort", abort)
          reject(error)
        }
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
    onError(handler: (error: Error) => void) {
      errorListeners.add(handler)
      return () => errorListeners.delete(handler)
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
