import { expect, test } from "bun:test"
import { resolve } from "node:path"
import { checkHealth, spawnServerProcess } from "./server-process"

function start(mode = "healthy") {
  const reservation = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response() })
  const port = reservation.port!
  reservation.stop(true)
  const output: string[] = []
  return {
    output,
    url: `http://127.0.0.1:${port}`,
    ...spawnServerProcess({
      executable: process.execPath,
      args: [resolve("test/fixtures/http-server.ts")],
      cwd: process.cwd(),
      env: { ...process.env, TEST_SERVER_MODE: mode, TEST_SERVER_PORT: String(port) },
      url: `http://127.0.0.1:${port}`,
      password: "test-password",
      onStdout: (message) => output.push(message),
    }),
  }
}

test("uses authenticated health checks and releases the process and port on stdin EOF", async () => {
  const server = start()
  try {
    await server.health.wait
    expect(server.output).toContain(`Basic ${Buffer.from("stodex:test-password").toString("base64")}`)
    expect(await checkHealth(server.url, "test-password")).toBe(true)
    await Promise.all([server.listener.stop(), server.listener.stop()])
    expect(await checkHealth(server.url, "test-password")).toBe(false)
  } finally {
    await server.listener.stop()
  }
})

for (const mode of ["exit-before", "exit-on-health"]) {
  test(`rejects readiness and stops polling after ${mode}`, async () => {
    const server = start(mode)
    try {
      await expect(server.health.wait).rejects.toThrow("Sidecar exited before health check passed")
      await server.listener.stop()
      const count = server.output.length
      await Bun.sleep(250)
      expect(server.output).toHaveLength(count)
    } finally {
      await server.listener.stop()
    }
  })
}

test("reports a missing server executable without waiting for the startup deadline", async () => {
  const server = spawnServerProcess({
    executable: resolve("missing-server.exe"),
    args: [],
    cwd: process.cwd(),
    env: process.env,
    url: "http://127.0.0.1:1",
    password: "test-password",
  })
  await expect(server.health.wait).rejects.toThrow()
  await server.listener.stop()
})
