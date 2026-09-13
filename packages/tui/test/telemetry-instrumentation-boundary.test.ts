import { expect, test } from "bun:test"
import { fileURLToPath } from "node:url"
import {
  bootstrapTelemetry,
  flushTelemetry,
  initializeTelemetry,
  isTelemetryEnabled,
  parseExporterTypes,
} from "../src-ccb/utils/telemetry/instrumentation"

test.each([
  [undefined, []],
  ["", []],
  ["none", []],
  ["console, otlp,none", ["console", "otlp"]],
  ["otlp,,console", ["otlp", "console"]],
] as const)("the retained exporter parser handles %j without configuring exporters", (input, output) => {
  expect(parseExporterTypes(input)).toEqual(output)
})

test("initialization returns no meter and flush remains safe before or after initialization", async () => {
  expect(isTelemetryEnabled()).toBe(false)
  expect(bootstrapTelemetry()).toBeUndefined()
  await expect(flushTelemetry()).resolves.toBeUndefined()
  const meter = await initializeTelemetry()
  expect(meter).toBeUndefined()
  await expect(flushTelemetry()).resolves.toBeUndefined()
})

test("legacy telemetry environment cannot load exporters, change providers, or send data", async () => {
  const requests: string[] = []
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      requests.push(request.url)
      return new Response("Telemetry is disabled", { status: 500 })
    },
  })
  try {
    const child = Bun.spawn(
      [
        process.execPath,
        "--eval",
        `import assert from 'node:assert/strict';
import { metrics, trace } from '@opentelemetry/api';
const meterProvider = metrics.getMeterProvider();
const tracerProvider = trace.getTracerProvider();
const beforeExitListeners = process.listenerCount('beforeExit');
const exitListeners = process.listenerCount('exit');
const environment = { ...process.env };
const loaded = new Set(Object.keys(require.cache));
const telemetry = await import(${JSON.stringify(new URL("../src-ccb/utils/telemetry/instrumentation.ts", import.meta.url).href)});
telemetry.bootstrapTelemetry();
assert.equal(telemetry.isTelemetryEnabled(), false);
await telemetry.flushTelemetry();
assert.equal(await telemetry.initializeTelemetry(), undefined);
await telemetry.flushTelemetry();
assert.deepEqual({ ...process.env }, environment);
assert.equal(metrics.getMeterProvider(), meterProvider);
assert.equal(trace.getTracerProvider(), tracerProvider);
assert.equal(process.listenerCount('beforeExit'), beforeExitListeners);
assert.equal(process.listenerCount('exit'), exitListeners);
assert.deepEqual(Object.keys(require.cache).filter(name => !loaded.has(name)), [${JSON.stringify(fileURLToPath(new URL("../src-ccb/utils/telemetry/instrumentation.ts", import.meta.url)))}]);
console.log('disabled');`,
      ],
      {
        cwd: fileURLToPath(new URL("..", import.meta.url)),
        env: {
          ...process.env,
          USER_TYPE: "ant",
          CLAUDE_CODE_ENABLE_TELEMETRY: "1",
          ENABLE_BETA_TRACING_DETAILED: "1",
          BETA_TRACING_ENDPOINT: server.url.href,
          OTEL_EXPORTER_OTLP_ENDPOINT: server.url.href,
          ANT_OTEL_EXPORTER_OTLP_ENDPOINT: server.url.href,
          OTEL_METRICS_EXPORTER: "otlp,prometheus",
          OTEL_LOGS_EXPORTER: "otlp",
          OTEL_TRACES_EXPORTER: "otlp",
          ANT_OTEL_METRICS_EXPORTER: "console",
          OTEL_EXPORTER_OTLP_PROTOCOL: "http/json",
        },
        stdout: "pipe",
        stderr: "pipe",
      },
    )
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ])
    expect({ exitCode, stderr }).toEqual({ exitCode: 0, stderr: "" })
    expect(stdout.trim()).toBe("disabled")
    expect(requests).toEqual([])
  } finally {
    server.stop(true)
  }
})
