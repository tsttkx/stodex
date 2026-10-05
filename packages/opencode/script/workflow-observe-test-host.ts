import assert from "node:assert/strict"
import path from "node:path"
import { Effect } from "effect"
import { SessionHost } from "../src/cli/session-host"
const root = path.resolve(process.argv[2]!)
assert.ok(root.startsWith(path.resolve("D:/stodex-tests") + path.sep))
const hosts = await Effect.runPromise(SessionHost.manager({ stateDirectory: path.join(root, "home/hosts") }).list())
assert.equal(hosts.length, 1)
const host = hosts[0]!
const response = await fetch(host.url + process.argv[3]!, {
  headers: { ...host.headers, "x-opencode-directory": path.join(root, "workspace") },
})
console.log(JSON.stringify({ status: response.status, data: await response.json() }))
