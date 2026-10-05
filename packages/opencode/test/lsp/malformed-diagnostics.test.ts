import { expect, test } from "bun:test"
import { spawn } from "node:child_process"
import path from "node:path"
import { pathToFileURL } from "node:url"
import { tmpdir, withTestInstance } from "../fixture/fixture"
import { LSPClient } from "../../src/lsp/client"
import { withTimeout } from "../../src/util/timeout"

for (const kind of ["document item", "workspace URI", "workspace URI type", "workspace row"] as const) {
  test(`LSP ignores malformed ${kind} and retains valid diagnostics`, async () => {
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
        message: "retained",
        severity: 1,
      }
      await client.connection.sendRequest(
        "test/configure-pull-diagnostics",
        kind === "document item"
          ? {
              registrations: [{}],
              documentDiagnostics: [
                null,
                { message: "bad", range: null },
                { ...diagnostic, relatedInformation: [null] },
                diagnostic,
              ],
            }
          : {
              registrations: [{ identifier: "workspace", workspaceDiagnostics: true }],
              workspaceDiagnostics: [
                kind === "workspace row"
                  ? null
                  : { uri: kind === "workspace URI type" ? 42 : "file://[broken]", items: [diagnostic] },
                { uri: pathToFileURL(file).href, items: [diagnostic] },
              ],
            },
      )
      await client.connection.sendRequest("test/register-configured-pull-diagnostics", {})
      const version = await client.notify.open({ path: file })
      const result = await withTimeout(
        client.waitForDiagnostics({ path: file, version, mode: kind === "document item" ? "document" : "full" }),
        1000,
      ).then(
        () => ({ ok: true }),
        (error: unknown) => ({ ok: false, error: String(error) }),
      )
      expect(result).toEqual({ ok: true })
      expect(client.diagnostics.get(file)?.map((item) => item.message)).toEqual(["retained"])
    } finally {
      await client.shutdown()
    }
  }, 30_000)
}

test("LSP push diagnostics ignore malformed payloads and clear on a valid empty report", async () => {
  await using tmp = await tmpdir()
  const file = path.join(tmp.path, "main.ts")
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
      message: "retained",
      severity: 1,
    }
    const uri = pathToFileURL(file).href
    await client.connection.sendNotification("test/publish-diagnostics", {
      uri,
      diagnostics: [null, { ...diagnostic, range: null }, diagnostic],
    })
    await client.connection.sendRequest("test/get-diagnostic-request-count", {})
    expect(client.diagnostics.get(file)?.map((item) => item.message)).toEqual(["retained"])
    for (const params of [
      null,
      { uri, diagnostics: {} },
      { uri: 42, diagnostics: [] },
      { uri: "file://[broken]", diagnostics: [] },
    ]) {
      await client.connection.sendNotification("test/publish-diagnostics", params)
    }
    await client.connection.sendRequest("test/get-diagnostic-request-count", {})
    expect(client.diagnostics.get(file)?.map((item) => item.message)).toEqual(["retained"])
    await client.connection.sendNotification("test/publish-diagnostics", { uri, diagnostics: [] })
    await client.connection.sendRequest("test/get-diagnostic-request-count", {})
    expect(client.diagnostics.get(file)).toEqual([])
  } finally {
    await client.shutdown()
  }
}, 30_000)
