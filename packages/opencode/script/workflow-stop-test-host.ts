import assert from "node:assert/strict"
import path from "node:path"
import { Effect } from "effect"
import { SessionSchema } from "@opencode-ai/core/session/schema"
import { SessionHost } from "../src/cli/session-host"

const root = path.resolve(process.argv[2]!)
assert.ok(root.startsWith(path.resolve("D:/stodex-tests") + path.sep), "Only isolated test roots")
const classification = process.argv[5] ?? "setup-failure"
assert.ok(["setup-failure", "quality-failure"].includes(classification), "Declare why this isolated trial is stopped")
const hosts = SessionHost.manager({ stateDirectory: path.join(root, "home/hosts") })
const id = SessionSchema.ID.make(process.argv[3]!)
await Bun.write(
  path.join(root, "measurement-notes.json"),
  JSON.stringify(
    {
      classification,
      reason:
        process.argv[4] ??
        "Pinned host rejected configured Luna with ModelUnavailableError before any provider turn. Explicit early stop; not a performance score.",
      at: Date.now(),
    },
    null,
    2,
  ),
)
await Effect.runPromise(hosts.stop(id))
console.log(JSON.stringify({ root, stopped: true, remaining: (await Effect.runPromise(hosts.list())).length }))
