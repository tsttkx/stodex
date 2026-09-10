export * as MonitorTool from "./monitor"

import { Schema } from "effect"
import { StringDecoder } from "node:string_decoder"

export const name = "Monitor"
export const DEFAULT_TIMEOUT_MS = 300_000
export const MAX_TIMEOUT_MS = 3_600_000
export const Input = Schema.Struct({
  command: Schema.String.check(Schema.isPattern(/^[^\x00-\x08\x0b\x0c\x0e-\x1f\x7f]*$/)).annotate({
    description: "Bash command or script. Each stdout line is an event; exit ends the watch.",
  }),
  description: Schema.String.annotate({ description: "Short human-readable name shown in notifications." }),
  timeout_ms: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1000), Schema.isLessThanOrEqualTo(MAX_TIMEOUT_MS))
    .pipe(Schema.optional).annotate({ description: "Deadline in milliseconds: default 300000, maximum 3600000. Ignored when persistent is true." }),
  persistent: Schema.Boolean.pipe(Schema.optional).annotate({ description: "Run until TaskStop or session end, without a deadline." }),
})

export const Output = Schema.Struct({ taskId: Schema.String, timeoutMs: Schema.Int, persistent: Schema.Boolean })

/** Official npm Monitor's 200ms batches, 500/3000 character bounds and token bucket.
 * Notifications are awaited by the pipe reader: a slow durable inbox cannot create
 * an unbounded Promise queue. Raw output is independently retained by the shell.
 */
export function stream(input: { notify: (text: string) => Promise<void>; stop: () => void; now?: () => number }) {
  const now = input.now ?? Date.now
  const decoder = new StringDecoder("utf8")
  let partial = ""
  let lineTruncated = false
  let batch = ""
  let tokens = 10
  let refilledAt = now()
  let suppressed = 0
  let suppressionStart: number | undefined
  let lastSuppressed: number | undefined
  let closed = false
  let failure: unknown
  let timer: ReturnType<typeof setTimeout> | undefined
  let pending = Promise.resolve()
  const deliver = async (text: string) => {
    if (closed) return
    const current = now()
    const refill = Math.floor((current - refilledAt) / 2000)
    if (refill > 0) {
      tokens = Math.min(10, tokens + refill)
      refilledAt += refill * 2000
    }
    if (tokens > 0) {
      tokens--
      if (suppressed > 0) {
        await input.notify(`[${suppressed} events suppressed — output rate too high. Consider using TaskStop to restart this monitor with a more selective filter.]`)
        suppressed = 0
        if (lastSuppressed !== undefined && current - lastSuppressed > 6000) suppressionStart = undefined
      }
      if (!closed) await input.notify(text)
      return
    }
    suppressed++
    lastSuppressed = current
    suppressionStart ??= current
    if (current - suppressionStart <= 30_000) return
    await input.notify(`[Monitor stopped — too much output (${suppressed} events suppressed over ${Math.round((current - suppressionStart) / 1000)}s). Restart with a more selective source.]`)
    throw new Error("Monitor stopped: output rate remained too high for 30 seconds")
  }
  const flush = () => {
    if (timer) clearTimeout(timer)
    timer = undefined
    if (!batch || closed || failure) return pending
    const text = batch
    batch = ""
    pending = pending.then(() => deliver(text)).catch((error) => { failure = error; input.stop() })
    return pending
  }
  const append = (text: string) => {
    // Consume complete lines before bounding the partial line. Clipping a whole
    // pipe chunk would discard earlier events and the beginning of long lines.
    let offset = 0
    while (offset < text.length) {
      const end = text.indexOf("\n", offset)
      const segment = text.slice(offset, end < 0 ? undefined : end)
      if (!lineTruncated) {
        const value = partial + segment
        lineTruncated = value.length > 1_048_576
        partial = value.slice(0, 1_048_576)
      }
      if (end < 0) break
      const line = partial.trim()
      const bounded = line.length > 500 || lineTruncated ? `${line.slice(0, 500)}...(truncated)` : line
      partial = ""
      lineTruncated = false
      offset = end + 1
      if (!bounded || batch.length > 3000) continue
      batch = [batch, bounded].filter(Boolean).join("\n")
      if (batch.length > 3000) batch = `${batch.slice(0, 3000)}\n...(truncated)`
    }
    if (batch && !timer) timer = setTimeout(() => { void flush() }, 200)
  }
  return {
    flush,
    async push(chunk: Uint8Array) {
      await pending
      if (failure) throw failure
      if (!closed) append(decoder.write(Buffer.from(chunk)))
    },
    async finish() {
      if (!closed) append(`${decoder.end()}\n`)
      await flush()
      closed = true
      if (failure) throw failure
    },
    close() {
      closed = true
      if (timer) clearTimeout(timer)
      timer = undefined
      batch = ""
      partial = ""
    },
  }
}
