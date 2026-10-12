type Read = { slow: boolean; start: () => void }
type Queue = { active: number; slow: number; pending: Read[] }
const reads = new Map<string, Queue>()

/** Leave HTTP/1.1 connections for event streams and prompt/control requests. */
export const webMetadataFetch = ((request: Request) => {
  const url = new URL(request.url)
  if (request.method !== "GET" || /\/events?$/.test(url.pathname) || request.headers.get("accept")?.includes("text/event-stream"))
    return fetch(request)
  if (request.signal.aborted) return Promise.reject(request.signal.reason)

  const queue: Queue = reads.get(url.origin) ?? { active: 0, slow: 0, pending: [] }
  reads.set(url.origin, queue)
  const pending = Promise.withResolvers<Response>()
  const slow = ["/mcp", "/command", "/experimental/resource"].includes(url.pathname)
  const onAbort = () => {
    const index = queue.pending.indexOf(entry)
    if (index === -1) return // The active fetch owns cancellation and releases its slot.
    queue.pending.splice(index, 1)
    request.signal.removeEventListener("abort", onAbort)
    pending.reject(request.signal.reason)
    drain(url.origin, queue)
  }
  const entry: Read = {
    slow,
    start() {
      queue.active++
      if (slow) queue.slow++
      // Release at headers without copying response bodies. Discovery endpoints
      // send headers only after their potentially slow tool startup completes.
      void fetch(request).then(pending.resolve, pending.reject).finally(() => {
        queue.active--
        if (slow) queue.slow--
        request.signal.removeEventListener("abort", onAbort)
        drain(url.origin, queue)
      })
    },
  }
  queue.pending.push(entry)
  request.signal.addEventListener("abort", onAbort, { once: true })
  if (request.signal.aborted) onAbort()
  drain(url.origin, queue)
  return pending.promise
}) as typeof fetch

function drain(origin: string, queue: Queue) {
  while (queue.active < 3) {
    // One slow discovery must not hold ordinary history/config reads behind it.
    const index = queue.pending.findIndex((entry) => !entry.slow || queue.slow === 0)
    if (index === -1) break
    queue.pending.splice(index, 1)[0].start()
  }
  if (!queue.active && !queue.pending.length && reads.get(origin) === queue) reads.delete(origin)
}
