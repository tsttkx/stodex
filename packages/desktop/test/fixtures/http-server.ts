if (process.env.TEST_SERVER_MODE === "exit-before") process.exit(3)
const server = Bun.serve({
  hostname: "127.0.0.1",
  port: Number(process.env.TEST_SERVER_PORT),
  fetch(request) {
    console.log(request.headers.get("authorization"))
    if (process.env.TEST_SERVER_MODE === "exit-on-health") {
      setImmediate(() => process.exit(4))
      return new Response("Starting", { status: 503 })
    }
    return Response.json({ healthy: true })
  },
})
process.stdin.resume()
process.stdin.once("end", () => {
  server.stop(true)
  process.exit(0)
})
