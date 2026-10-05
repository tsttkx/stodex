import { expect, test } from "bun:test"
import { spawn } from "node:child_process"
import path from "node:path"
import { pathToFileURL } from "node:url"
import { tmpdir, withTestInstance } from "../fixture/fixture"
import { LSPClient } from "../../src/lsp/client"
import { withTimeout } from "../../src/util/timeout"

for (const [phase, empty] of [
  ["slow report", false],
  ["slow sibling", false],
  ["slow report", true],
  ["slow sibling", true],
] as const)
  test(`workspace diagnostics honor a related file version with a ${phase} and ${empty ? "empty" : "old"} results`, async () => {
    await using tmp = await tmpdir()
    const file = path.join(tmp.path, "main.ts")
    const related = path.join(tmp.path, "related.ts")
    await Bun.write(file, "let x = 1\n")
    await Bun.write(related, "let y = 1\n")
    const server = {
      process: spawn(process.execPath, [path.resolve(import.meta.dir, "../fixture/lsp/fake-lsp-server.js")], {
        stdio: "pipe",
      }),
    }
    const client = await withTestInstance({
      directory: tmp.path,
      fn: (instance) => LSPClient.create({ serverID: "fake", server, root: tmp.path, directory: tmp.path, instance }),
    })
    try {
      const diagnostic = {
        range: { start: { line: 0, character: 0 }, end: { line: 0, character: 3 } },
        message: "old",
        severity: 1,
      }
      const version = await client.notify.open({ path: file })
      const relatedVersion = await client.notify.open({ path: related })
      await client.connection.sendRequest("test/configure-pull-diagnostics", {
        registrations: [{ identifier: "workspace", workspaceDiagnostics: true }],
        workspaceDiagnostics: [
          { uri: pathToFileURL(related).href, version: relatedVersion, items: empty ? [] : [diagnostic] },
        ],
        delayMs: phase === "slow report" ? 700 : 0,
        workspaceDelayMsByIdentifier: { workspace: 700 },
      })
      await client.connection.sendRequest("test/register-configured-pull-diagnostics", {})
      const pending = client.waitForDiagnostics({ path: file, version, mode: "full" })
      expect(await client.connection.sendRequest<number>("test/get-diagnostic-request-count", {})).toBeGreaterThan(0)
      await Bun.write(related, "let y = 2\n")
      const next = await client.notify.open({ path: related })
      await client.connection.sendRequest("test/configure-pull-diagnostics", {
        registrations: [{ identifier: "workspace", workspaceDiagnostics: true }],
        workspaceDiagnostics: [
          { uri: pathToFileURL(related).href, version: next, items: [{ ...diagnostic, message: "new" }] },
        ],
      })
      await withTimeout(client.waitForDiagnostics({ path: related, version: next, mode: "full" }), 2000)
      expect(client.diagnostics.get(related)?.map((item) => item.message)).toEqual(["new"])
      await withTimeout(pending, 2000)
      expect(client.diagnostics.get(related)?.map((item) => item.message)).toEqual(["new"])
    } finally {
      await client.shutdown()
    }
  }, 30_000)

for (const version of [0, null])
  test(`workspace diagnostics accept a current or unknown version: ${version}`, async () => {
    await using tmp = await tmpdir()
    const file = path.join(tmp.path, "main.ts")
    await Bun.write(file, "let x = 1\n")
    const server = {
      process: spawn(process.execPath, [path.resolve(import.meta.dir, "../fixture/lsp/fake-lsp-server.js")], {
        stdio: "pipe",
      }),
    }
    const client = await withTestInstance({
      directory: tmp.path,
      fn: (instance) => LSPClient.create({ serverID: "fake", server, root: tmp.path, directory: tmp.path, instance }),
    })
    try {
      const current = await client.notify.open({ path: file })
      await client.connection.sendRequest("test/configure-pull-diagnostics", {
        registrations: [{ identifier: "workspace", workspaceDiagnostics: true }],
        workspaceDiagnostics: [
          {
            uri: pathToFileURL(file).href,
            version,
            items: [
              {
                range: { start: { line: 0, character: 0 }, end: { line: 0, character: 3 } },
                message: "current",
                severity: 1,
              },
            ],
          },
        ],
      })
      await client.connection.sendRequest("test/register-configured-pull-diagnostics", {})
      await withTimeout(client.waitForDiagnostics({ path: file, version: current, mode: "full" }), 2000)
      expect(client.diagnostics.get(file)?.map((item) => item.message)).toEqual(["current"])
    } finally {
      await client.shutdown()
    }
  }, 30_000)
