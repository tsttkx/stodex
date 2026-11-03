import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { readdir } from "node:fs/promises"
import path from "node:path"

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
  } finally {
    await resumed.stop()
  }
  assert.equal(await Bun.file(path.join(process.env.STODEX_AGENT_HOST_STATE!, "agent-hosts", fresh.sessionID + ".json")).exists(), false)
  console.log("FRESH_AND_RESUMED_TERMINAL_CONNECTED")
} finally {
  await fresh.stop()
}
