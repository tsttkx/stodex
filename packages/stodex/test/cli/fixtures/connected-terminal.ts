import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { readdir } from "node:fs/promises"
import path from "node:path"
import { testProviderConfig } from "../../lib/test-provider"
import { reply } from "../../lib/llm-server"

const audit = path.join(process.cwd(), "terminal-health.jsonl")
Bun.plugin({ name: "observe-real-terminal-health", setup(build) {
  build.onLoad({ filter: /[\\/]cli[\\/]session-host-control\.ts$/ }, args => {
    const source = readFileSync(args.path, "utf8")
    const anchor = 'const response = await fetch(new URL("/api/health", host.url), {'
    assert.equal(source.split(anchor).length, 2, "Terminal health observer did not bind")
    return { loader: "ts", contents: source.replace(anchor,
      `require("node:fs").appendFileSync(${JSON.stringify(audit)}, JSON.stringify({hostID: record.hostID, authenticated: host.headers.Authorization?.startsWith("Basic ")}) + "\\n");\n` + anchor) }
  })
} })
const { TuiSessionHost } = await import("../../../src/cli/tui/session-host")
const directory = process.cwd()
const started = Promise.withResolvers<void>()
const finish = Promise.withResolvers<void>()
let calls = 0
using provider = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  async fetch(request) {
    const body = await request.json() as { tools?: unknown[] }
    const main = Boolean(body.tools?.length)
    if (main) {
      calls++
      started.resolve()
      await finish.promise
    }
    const item = reply().text(main ? "DETACHED_REPLY" : "Test session").stop().item()
    assert.equal(item.type, "sse")
    const data = [...item.head, ...item.tail].map(line => "data: " + JSON.stringify(line) + "\n\n").join("")
    return new Response(data + "data: [DONE]\n\n", { headers: { "Content-Type": "text/event-stream" } })
  },
})
process.env.STODEX_CONFIG_CONTENT = JSON.stringify({
  ...testProviderConfig(provider.url + "v1"), model: "test/test-model", autoMemoryEnabled: false, autoDreamEnabled: false,
})
const fresh = await TuiSessionHost.prepare({ directory })
try {
  assert.equal(fresh.createdHost, true)
  const clients = path.join(process.env.STODEX_AGENT_HOST_STATE!, "agent-hosts", fresh.sessionID + ".clients")
  assert.equal((await readdir(clients)).length, 1)
  const first = readFileSync(audit, "utf8").trim().split("\n").map(line => JSON.parse(line))
  assert.equal(first.length, 1)
  assert.equal(first[0].authenticated, true)
  const resumed = await TuiSessionHost.prepare({ directory, sessionID: fresh.sessionID })
  try {
    assert.equal(resumed.createdHost, false)
    assert.equal(resumed.url, fresh.url)
    assert.equal((await readdir(clients)).length, 2)
    const both = readFileSync(audit, "utf8").trim().split("\n").map(line => JSON.parse(line))
    assert.deepEqual(both, [first[0], first[0]])
    const state = await fetch(resumed.url + "/api/session/" + resumed.sessionID, { headers: resumed.headers })
    assert.equal(state.status, 200)
    assert.equal((await state.json()).data.id, resumed.sessionID)
    for (const terminal of [fresh, resumed]) {
      const connect = () => terminal.host.connect(terminal.sessionID, directory)
      const release = () => terminal.host.release(terminal.sessionID)
      // Both terminals own one lease. Only the caller's prior lease may be
      // replaced when its connect follows a release in the same tick.
      const before = await readdir(clients)
      await Promise.all([release(), connect()])
      const after = await readdir(clients)
      assert.equal(after.length, 2)
      assert.equal(before.filter(file => after.includes(file)).length, 1)
      await Promise.all([connect(), release()])
      assert.equal((await readdir(clients)).length, 1)
      // The final connect must not join the one before the queued release.
      const probes = readFileSync(audit, "utf8").trim().split("\n").length
      await Promise.all([connect(), release(), connect(), connect()])
      assert.equal((await readdir(clients)).length, 2)
      assert.equal(readFileSync(audit, "utf8").trim().split("\n").length, probes + 2)
    }
    await fresh.stop()
    assert.equal((await readdir(clients)).length, 1)
    const api = resumed.url + "/api/session/" + resumed.sessionID
    const admitted = await fetch(api + "/prompt", {
      method: "POST", headers: { ...resumed.headers, "Content-Type": "application/json" },
      body: JSON.stringify({ prompt: { text: "Verify the disconnect boundary" } }),
    })
    assert.equal(admitted.status, 200)
    await started.promise
    await resumed.stop()
    const rejoined = await TuiSessionHost.prepare({ directory, sessionID: resumed.sessionID })
    try {
      assert.equal(rejoined.createdHost, false)
      assert.equal(rejoined.url, resumed.url)
      finish.resolve()
      const deadline = AbortSignal.timeout(15_000)
      for (;;) {
        const status = await fetch(rejoined.url + "/api/session/active", { headers: rejoined.headers, signal: deadline })
        assert.equal(status.status, 200)
        if (!(resumed.sessionID in (await status.json()).data)) break
        await Bun.sleep(25)
      }
      const history = await fetch(api + "/message", { headers: rejoined.headers })
      assert.equal(history.status, 200)
      assert.match(await history.text(), /DETACHED_REPLY/)
      assert.equal(calls, 1)
    } finally {
      finish.resolve()
      await rejoined.stop()
    }
  } finally {
    finish.resolve()
    await resumed.stop()
  }
  assert.equal(await Bun.file(path.join(process.env.STODEX_AGENT_HOST_STATE!, "agent-hosts", fresh.sessionID + ".json")).exists(), false)
  console.log("FRESH_AND_RESUMED_TERMINAL_CONNECTED")
} finally {
  await fresh.stop()
}
