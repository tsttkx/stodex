// The desktop owns this process through its stdin pipe. EOF also handles an
// unexpected parent exit without relying on Windows signal emulation.
export async function runDesktopServer() {
  const port = Number(process.env.STODEX_PORT)
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("Invalid desktop server port")
  if (!process.env.STODEX_SERVER_PASSWORD) throw new Error("Desktop server authentication is required")
  const { Server } = await import("../server/server")
  const stopped = Promise.withResolvers<void>()
  const stop = () => stopped.resolve()
  process.stdin.once("end", stop)
  process.once("SIGTERM", stop)
  process.once("SIGINT", stop)
  process.stdin.resume()
  try {
    const server = await Server.listen({ hostname: "127.0.0.1", port, cors: ["oc://renderer"] })
    try {
      await stopped.promise
    } finally {
      await server.stop(true)
    }
  } finally {
    process.stdin.off("end", stop)
    process.off("SIGTERM", stop)
    process.off("SIGINT", stop)
    process.stdin.pause()
  }
}
