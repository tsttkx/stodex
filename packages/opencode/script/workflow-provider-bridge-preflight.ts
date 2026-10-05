import assert from "node:assert/strict"
import path from "node:path"
import { mkdir } from "node:fs/promises"
import { startProviderBridge } from "./fixtures/workflow-benchmark/provider-bridge"

const root = `D:/stodex-tests/provider-bridge-controls-${Date.now()}`
await mkdir(root, { recursive: true })
for (const file of ["provider-bridge.ts", "agentbench-provider-relay.py"])
  await Bun.write(path.join(root, file), Bun.file(path.join(import.meta.dir, "fixtures/workflow-benchmark", file)))
const observations: Array<{ route: string; model: unknown; auth: string | null; mode: unknown }> = []
const cancellation = { observed: false }
const server = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  async fetch(request) {
    const body = (await request.json()) as Record<string, unknown>
    observations.push({
      route: new URL(request.url).pathname,
      model: body.model,
      auth: request.headers.get("authorization"),
      mode: body.mode,
    })
    assert.equal(request.headers.get("authorization"), "Bearer controller-only-test-secret")
    assert.equal(request.headers.get("x-container-header"), null)
    if (body.mode === "error")
      return Response.json(
        { error: "controlled rate limit" },
        { status: 429, headers: { "retry-after": "7", "x-request-id": "control-request-id" } },
      )
    if (body.mode === "stream") {
      const stream = new ReadableStream<Uint8Array>({
        async start(controller) {
          controller.enqueue(new TextEncoder().encode('data: {"delta":"中文"}\n\n'))
          await Bun.sleep(400)
          controller.enqueue(new TextEncoder().encode('data: {"usage":{"input_tokens":11,"output_tokens":2}}\n\n'))
          controller.close()
        },
      })
      return new Response(stream, { headers: { "content-type": "text/event-stream" } })
    }
    if (body.mode === "cancel") {
      const state = { count: 0 }
      return new Response(
        new ReadableStream<Uint8Array>({
          async pull(controller) {
            await Bun.sleep(120)
            if (cancellation.observed) return
            if (state.count++ >= 20) {
              controller.close()
              return
            }
            controller.enqueue(new TextEncoder().encode('data: {"delta":"still running"}\n\n'))
          },
          cancel() {
            cancellation.observed = true
          },
        }),
        { headers: { "content-type": "text/event-stream" } },
      )
    }
    return Response.json({ echoed: body, usage: { input_tokens: 7, output_tokens: 3 } })
  },
})
const name = `stodex-provider-control-${crypto.randomUUID()}`
const report: Record<string, unknown> = {
  kind: "synthetic-provider-transport-controls-not-model-score",
  passed: false,
  root,
}
const created = await run([
  "docker",
  "run",
  "--detach",
  "--name",
  name,
  "--label",
  "stodex.experiment=provider-bridge-control",
  "--network",
  "none",
  "--memory",
  "1g",
  "--pids-limit",
  "128",
  "--security-opt",
  "no-new-privileges",
  "--entrypoint",
  "/bin/sleep",
  "python:3.12-slim",
  "infinity",
])
assert.equal(created.exitCode, 0, created.stderr)
const container = created.stdout.trim()
assert.match(container, /^[a-f0-9]{64}$/)
const bridges: Array<Awaited<ReturnType<typeof startProviderBridge>>> = []
try {
  assert.equal((await run(["docker", "exec", container, "mkdir", "-p", "/opt/stodex"])).exitCode, 0)
  assert.equal(
    (
      await run([
        "docker",
        "cp",
        path.join(root, "agentbench-provider-relay.py"),
        `${container}:/opt/stodex/provider-relay.py`,
      ])
    ).exitCode,
    0,
  )
  const inspect = JSON.parse((await run(["docker", "inspect", container])).stdout)[0]
  assert.deepEqual(inspect.Mounts, [])
  assert.equal(inspect.HostConfig.NetworkMode, "none")
  assert.equal(inspect.HostConfig.Privileged, false)
  report.container = { id: container, image: inspect.Image, network: "none", mounts: [] }
  const bridge = await startProviderBridge({
    containerID: container,
    baseURL: server.url.origin + "/api/v1",
    model: "control-model",
    headers: { Authorization: "Bearer controller-only-test-secret" },
    evidence: path.join(root, "sequential"),
    maxRequests: 4,
  })
  bridges.push(bridge)
  const sequential = await client(
    bridge.port,
    `
results = []
for route, body in [('/v1/responses', {'model':'control-model','mode':'json','message':'中文'}),('/v1/responses',{'model':'control-model','mode':'stream','stream':True}),('/v1/chat/completions',{'model':'control-model','mode':'error'}),('/v1/responses',{'model':'unauthorized-model'}),('/v1/responses',{'model':'control-model'}),('/v1/responses?url=http://host.invalid',{'model':'control-model'}),('/file/read',{'model':'control-model'})]:
    started = time.monotonic()
    response = call(route, body)
    first = response.readline()
    first_at = time.monotonic()
    remainder = response.read()
    results.append({'status':response.status,'body':(first+remainder).decode(),'retryAfter':response.headers.get('retry-after'),'requestID':response.headers.get('x-request-id'),'firstMs':(first_at-started)*1000,'totalMs':(time.monotonic()-started)*1000})
    response.close()
print(json.dumps(results))
`,
  )
  assert.equal(sequential.exitCode, 0, sequential.stderr)
  const results = JSON.parse(sequential.stdout) as Array<{
    status: number
    body: string
    firstMs: number
    totalMs: number
    retryAfter: string | null
    requestID: string | null
  }>
  assert.deepEqual(
    results.map((result) => result.status),
    [200, 200, 429, 502, 502, 404, 404],
  )
  assert.equal(JSON.parse(results[0]!.body).echoed.message, "中文")
  assert.equal(results[1]!.body, 'data: {"delta":"中文"}\n\ndata: {"usage":{"input_tokens":11,"output_tokens":2}}\n\n')
  assert.ok(results[1]!.totalMs - results[1]!.firstMs >= 200, "Streaming response was buffered until completion")
  assert.equal(JSON.parse(results[2]!.body).error, "controlled rate limit")
  assert.equal(results[2]!.retryAfter, "7")
  assert.equal(results[2]!.requestID, "control-request-id")
  const sequentialReport = await bridge.close()
  bridges.pop()
  assert.equal(sequentialReport.requests, 5)
  assert.equal(sequentialReport.providerRequests, 3)
  assert.equal(sequentialReport.exitCode, 0)
  assert.equal(sequentialReport.transportEnded, true)
  for (const index of [1, 2, 3])
    assert.equal(
      await Bun.file(path.join(root, "sequential", String(index), "response.body")).text(),
      results[index - 1]!.body,
    )
  assert.equal(observations.length, 3)
  assert.ok(observations.every((entry) => entry.route.startsWith("/api/v1/") && entry.model === "control-model"))
  report.sequential = {
    results,
    requests: sequentialReport.requests,
    providerRequests: sequentialReport.providerRequests,
  }
  const parallel = await startProviderBridge({
    containerID: container,
    baseURL: server.url.origin + "/api/v1",
    model: "control-model",
    headers: { Authorization: "Bearer controller-only-test-secret" },
    evidence: path.join(root, "parallel"),
    maxRequests: 3,
  })
  bridges.push(parallel)
  const concurrent = await client(
    parallel.port,
    `
from concurrent.futures import ThreadPoolExecutor
def one(index):
    with call('/responses',{'model':'control-model','index':index}) as response:
        return json.load(response)['echoed']['index']
with ThreadPoolExecutor(max_workers=2) as pool:
    print(json.dumps(list(pool.map(one,[1,2]))))
`,
  )
  assert.equal(concurrent.exitCode, 0, concurrent.stderr)
  assert.deepEqual(JSON.parse(concurrent.stdout), [1, 2])
  const cancelled = await client(
    parallel.port,
    `
response = call('/responses',{'model':'control-model','mode':'cancel','stream':True})
first = response.readline()
response.close()
print(json.dumps({'first':first.decode()}))
`,
  )
  assert.equal(cancelled.exitCode, 0, cancelled.stderr)
  for (let attempt = 0; attempt < 40 && !cancellation.observed; attempt++) await Bun.sleep(100)
  assert.equal(cancellation.observed, true, "Client cancellation did not cancel upstream")
  const parallelReport = await parallel.close()
  bridges.pop()
  assert.equal(parallelReport.providerRequests, 3)
  assert.equal(parallelReport.records.filter((record) => record.complete === false).length, 1)
  assert.equal(parallelReport.exitCode, 0)
  report.parallel = { isolation: true, cancelledUpstream: true, incompleteRequests: 1 }
  report.passed = true
} catch (error) {
  report.error = {
    type: error instanceof Error ? error.name : "UnknownError",
    message: error instanceof Error ? error.message : String(error),
  }
  throw error
} finally {
  for (const bridge of bridges) await bridge.close()
  server.stop(true)
  const inspection = JSON.parse((await run(["docker", "inspect", container])).stdout)[0]
  assert.equal(inspection.Config.Labels["stodex.experiment"], "provider-bridge-control")
  assert.equal(inspection.Name, "/" + name)
  assert.equal((await run(["docker", "rm", "--force", container])).exitCode, 0)
  report.removed = true
  await Bun.write(path.join(root, "report.json"), JSON.stringify(report, null, 2))
  console.log(JSON.stringify({ root, passed: report.passed, removed: report.removed }))
}

async function run(args: string[]) {
  const child = Bun.spawn(args, { stdout: "pipe", stderr: "pipe", timeout: 30_000 })
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ])
  return { stdout, stderr, exitCode }
}

function client(port: number, script: string) {
  return run([
    "docker",
    "exec",
    container,
    "python3",
    "-c",
    `
import json,time,urllib.request,urllib.error
def call(route, body):
    request = urllib.request.Request('http://127.0.0.1:${port}'+route,data=json.dumps(body).encode(),headers={'Content-Type':'application/json','Authorization':'Bearer container-header-must-not-leak','X-Container-Header':'must-not-leak'})
    try: return urllib.request.urlopen(request,timeout=10)
    except urllib.error.HTTPError as error: return error
${script}`,
  ])
}
