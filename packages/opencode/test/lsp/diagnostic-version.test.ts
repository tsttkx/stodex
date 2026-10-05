import { expect, test } from "bun:test"
import { spawn } from "node:child_process"
import path from "node:path"
import { pathToFileURL } from "node:url"
import { tmpdir, withTestInstance } from "../fixture/fixture"
import { LSPClient } from "../../src/lsp/client"
import { withTimeout } from "../../src/util/timeout"

for (const mode of ["document", "full"] as const)
  test(`old ${mode} diagnostic responses cannot replace a newer document version`, async () => {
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
      const diagnostic = {
        range: { start: { line: 0, character: 0 }, end: { line: 0, character: 3 } },
        message: "old",
        severity: 1,
      }
      await client.connection.sendRequest("test/configure-pull-diagnostics", {
        registrations: [{}],
        documentDiagnostics: [diagnostic],
        delayMs: 700,
      })
      await client.connection.sendRequest("test/register-configured-pull-diagnostics", {})
      const firstVersion = await client.notify.open({ path: file })
      const first = client.waitForDiagnostics({ path: file, version: firstVersion, mode })
      expect(await client.connection.sendRequest<number>("test/get-diagnostic-request-count", {})).toBeGreaterThan(0)
      await client.connection.sendRequest("test/configure-pull-diagnostics", {
        registrations: [{}],
        documentDiagnostics: [{ ...diagnostic, message: "new" }],
      })
      await Bun.write(file, "let x = 2\n")
      const secondVersion = await client.notify.open({ path: file })
      await withTimeout(client.waitForDiagnostics({ path: file, version: secondVersion, mode }), 2000)
      expect(client.diagnostics.get(file)?.map((item) => item.message)).toEqual(["new"])
      await withTimeout(first, 2000)
      expect(client.diagnostics.get(file)?.map((item) => item.message)).toEqual(["new"])
    } finally {
      await client.shutdown()
    }
  }, 30_000)

test("old pushed diagnostics cannot replace a newer document version", async () => {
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
    const version = await client.notify.open({ path: file })
    await Bun.write(file, "let x = 2\n")
    const next = await client.notify.open({ path: file })
    const uri = pathToFileURL(file).href
    const diagnostic = {
      range: { start: { line: 0, character: 0 }, end: { line: 0, character: 3 } },
      message: "new",
      severity: 1,
    }
    await client.connection.sendNotification("test/publish-diagnostics", {
      uri,
      version: next,
      diagnostics: [diagnostic],
    })
    await client.connection.sendRequest("test/get-diagnostic-request-count", {})
    expect(client.diagnostics.get(file)?.map((item) => item.message)).toEqual(["new"])
    await client.connection.sendNotification("test/publish-diagnostics", {
      uri,
      version,
      diagnostics: [{ ...diagnostic, message: "old" }],
    })
    await client.connection.sendRequest("test/get-diagnostic-request-count", {})
    expect(client.diagnostics.get(file)?.map((item) => item.message)).toEqual(["new"])
    await client.connection.sendNotification("test/publish-diagnostics", {
      uri,
      diagnostics: [{ ...diagnostic, message: "unversioned" }],
    })
    await client.connection.sendRequest("test/get-diagnostic-request-count", {})
    expect(client.diagnostics.get(file)?.map((item) => item.message)).toEqual(["unversioned"])
  } finally {
    await client.shutdown()
  }
}, 30_000)
