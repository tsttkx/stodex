import { expect, test } from "bun:test"
import path from "node:path"
import { tmpdir } from "../fixture/fixture"
import { startProviderBridge } from "../../script/fixtures/workflow-benchmark/provider-bridge"

test("preflight rejects real HTTP requests before upstream dispatch while normal transport still works", async () => {
  await using directory = await tmpdir()
  const received: string[] = []
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      received.push(await request.text())
      return Response.json({ usage: { input_tokens: 2, output_tokens: 1 } })
    },
  })
  try {
    for (const allowProviderRequests of [false, true]) {
      const evidence = path.join(directory.path, String(allowProviderRequests))
      const bridge = await startProviderBridge({
        baseURL: server.url.origin + "/v1", model: "control-model", headers: {},
        evidence, maxRequests: 2, allowProviderRequests,
      })
      try {
        const response = await fetch(`http://127.0.0.1:${bridge.port}/v1/responses`, {
          method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ model: "control-model", input: "notification" }),
          signal: AbortSignal.timeout(10_000),
        })
        expect(response.status).toBe(allowProviderRequests ? 200 : 502)
        await response.text()
      } finally {
        await bridge.close()
      }
      const report = await Bun.file(path.join(evidence, "transport.json")).json()
      expect(received.length).toBe(allowProviderRequests ? 1 : 0)
      expect(report.requests).toBe(1)
      expect(report.providerRequests).toBe(allowProviderRequests ? 1 : 0)
      expect(report.transportEnded).toBe(true)
      expect(report.exitCode).toBe(0)
      if (!allowProviderRequests) {
        expect(report.records[0].blocked).toBe("preflight")
        expect(report.records[0].dispatched).toBeUndefined()
        expect(await Bun.file(path.join(evidence, "1/request.json")).exists()).toBe(true)
      }
    }
  } finally {
    await server.stop(true)
  }
}, 30_000)

test("cleanup freezes new dispatch while an actual in-flight response finishes with usage", async () => {
  await using directory = await tmpdir()
  const started=Promise.withResolvers<void>()
  const release=Promise.withResolvers<void>()
  const received:string[]=[]
  const server=Bun.serve({hostname:"127.0.0.1",port:0,async fetch(request){
    received.push(await request.text());started.resolve();await release.promise
    return Response.json({usage:{input_tokens:7,output_tokens:3}})
  }})
  const bridge=await startProviderBridge({baseURL:server.url.origin+"/v1",model:"control-model",headers:{},evidence:directory.path,maxRequests:3})
  const state={closed:false}
  const request=()=>fetch(`http://127.0.0.1:${bridge.port}/v1/responses`,{method:"POST",body:JSON.stringify({model:"control-model"}),signal:AbortSignal.timeout(10_000)})
  try {
    const first=request()
    await started.promise
    const draining=bridge.drain(5_000)
    const denied=await request()
    expect(denied.status).toBe(502);await denied.text()
    expect(received).toHaveLength(1)
    release.resolve()
    expect(await (await first).json()).toEqual({usage:{input_tokens:7,output_tokens:3}})
    expect((await draining).drained).toBe(true)
    const report=await bridge.close()
    state.closed=true
    expect(report.providerRequests).toBe(1)
    expect(report.records[0]?.complete).toBe(true)
    expect(report.records[1]?.blocked).toBe("draining")
    expect(await Bun.file(path.join(directory.path,"1/response.body")).json()).toEqual({usage:{input_tokens:7,output_tokens:3}})
  } finally {release.resolve();if(!state.closed)await bridge.close();await server.stop(true)}
},30_000)

test("drain deadline leaves unfinished usage explicit instead of pretending completion", async () => {
  await using directory=await tmpdir()
  const started=Promise.withResolvers<void>()
  const release=Promise.withResolvers<void>()
  const server=Bun.serve({hostname:"127.0.0.1",port:0,async fetch(){started.resolve();await release.promise;return Response.json({usage:{input_tokens:1,output_tokens:1}})}})
  const bridge=await startProviderBridge({baseURL:server.url.origin+"/v1",model:"control-model",headers:{},evidence:directory.path,maxRequests:2})
  const state={closed:false}
  const request=fetch(`http://127.0.0.1:${bridge.port}/v1/responses`,{method:"POST",body:JSON.stringify({model:"control-model"}),signal:AbortSignal.timeout(10_000)}).then(response=>response.text(),()=>undefined)
  try {
    await started.promise
    const result=await bridge.drain(20)
    expect(result.drained).toBe(false);expect(result.pending).toHaveLength(1)
    const report=await bridge.close()
    state.closed=true
    await request
    expect(report.providerRequests).toBe(1)
    expect(report.records[0]?.complete).toBe(false)
    expect(report.records[0]?.errorType).toBeDefined()
  } finally {release.resolve();if(!state.closed)await bridge.close();await server.stop(true)}
},30_000)
