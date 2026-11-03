import { expect, test } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { startupEnvironment } from "../fixture/startup-environment"

test.each(["local", "export"])("%s startup logging keeps its configured outputs", async (mode) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "stodex-log-startup-"))
  const batches: { path: string; body: string }[] = []
  const collector = mode === "export" ? Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(request) {
      batches.push({ path: new URL(request.url).pathname, body: await request.text() })
      return Response.json({})
    },
  }) : undefined
  try {
    const child = Bun.spawn([process.execPath, "run", path.join(import.meta.dir, "../fixture/observability-startup.ts"), mode], {
      env: {
        ...await startupEnvironment(dir),
        STODEX_PRINT_LOGS: "1",
        STODEX_LOG_LEVEL: "warn",
        ...(collector ? { OTEL_EXPORTER_OTLP_ENDPOINT: collector.url.origin } : {}),
      },
      stdout: "pipe", stderr: "pipe",
    })
    const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited])
    expect(code, err).toBe(0)
    for (const output of [out, err]) {
      expect(output).toContain("startup-observability-marker")
      expect(output).toContain("nested.actual=enabled")
      expect(output).not.toContain("startup-info-filter")
    }
    if (collector) {
      expect(batches.some((item) => item.path === "/v1/logs" && item.body.includes("startup-observability-marker"))).toBe(true)
      expect(batches.some((item) => item.path === "/v1/traces" && item.body.includes("startup-observability-span"))).toBe(true)
    }
  } finally {
    await collector?.stop(true)
    await rm(dir, { recursive: true, force: true })
  }
}, 30_000)
