import type { ConsoleTransport } from "electron-log"
import type { Writable } from "node:stream"

export function initConsoleTransport(
  transport: Pick<ConsoleTransport, "writeFn" | "level">,
  streams: readonly Writable[] = [process.stdout, process.stderr],
) {
  const onError = (error: unknown) => {
    if (typeof error !== "object" || error === null || !("code" in error) || error.code !== "EPIPE") throw error
    transport.level = false
  }

  // A detached launcher's pipe can fail after writeFn returns. Keep the file
  // transport alive while handling errors on the two console streams themselves.
  streams.forEach((stream) => stream.on("error", onError))
  const write = transport.writeFn.bind(transport)
  transport.writeFn = (options) => {
    try {
      write(options)
    } catch (error) {
      onError(error)
    }
  }
}
