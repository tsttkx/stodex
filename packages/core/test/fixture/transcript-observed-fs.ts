import fs from "node:fs/promises"

// Delegate every operation to the real filesystem. Only the selected append is faulted,
// after real bytes have reached the file, so recovery cannot pass by ignoring a mock.
export const counts = { queries: 0, mkdir: 0, open: 0, stat: 0, fstat: 0, append: 0, bytes: 0, close: 0 }
export const injection: { next?: "partial" | "interrupt" } = {}
export const started = Promise.withResolvers<void>()
export const release = Promise.withResolvers<void>()

export function mkdir(...args: Parameters<typeof fs.mkdir>) {
  counts.mkdir++
  return fs.mkdir(...args)
}

export function stat(target: string, options: { bigint: true }) {
  counts.stat++
  return fs.stat(target, options)
}

export async function open(...args: Parameters<typeof fs.open>) {
  counts.open++
  const handle = await fs.open(...args)
  return {
    stat(options: { bigint: true }) {
      counts.fstat++
      return handle.stat(options)
    },
    read: handle.read.bind(handle),
    truncate: handle.truncate.bind(handle),
    async write(data: Buffer, offset: number, length: number, position: number) {
      counts.append++
      const result = await handle.write(data, offset, length, position)
      counts.bytes += result.bytesWritten
      return result
    },
    async appendFile(text: Buffer | string, encoding?: BufferEncoding) {
      counts.append++
      const fault = injection.next
      delete injection.next
      const data = typeof text === "string" ? Buffer.from(text, encoding) : text
      const written = fault ? data.subarray(0, 13) : data
      await handle.appendFile(written)
      counts.bytes += written.byteLength
      if (fault === "interrupt") {
        started.resolve()
        await release.promise
      }
      if (fault) throw new Error("INJECTED_PARTIAL_TRANSCRIPT")
    },
    close() {
      counts.close++
      return handle.close()
    },
  }
}
