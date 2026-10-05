import fs from "node:fs/promises"
import path from "node:path"
import { createMessageConnection, ResponseError, StreamMessageReader, StreamMessageWriter } from "vscode-jsonrpc/node"

const connection = createMessageConnection(
  new StreamMessageReader(process.stdin),
  new StreamMessageWriter(process.stdout),
)
const state = { identity: "" }
connection.onRequest(
  "initialize",
  async (params: { rootUri: string; initializationOptions: { identity: string; mode: string } }) => {
    state.identity = params.initializationOptions.identity
    const file = path.join(process.cwd(), `cache-ready-${state.identity}-${process.pid}.json`)
    await fs.writeFile(
      file + ".tmp",
      JSON.stringify({ identity: state.identity, pid: process.pid, cwd: process.cwd(), rootUri: params.rootUri }),
    )
    await fs.rename(file + ".tmp", file)
    if (params.initializationOptions.mode === "fail")
      return new ResponseError(-32603, "Controlled initialization failure")
    if (params.initializationOptions.mode === "hold") {
      const deadline = Date.now() + 12_000
      while (!(await Bun.file(path.join(process.cwd(), "release-cache-init")).exists())) {
        if (Date.now() > deadline) return new ResponseError(-32603, "Owned initialize was not released")
        await Bun.sleep(10)
      }
    }
    return { capabilities: { textDocumentSync: 1, hoverProvider: true } }
  },
)
connection.onRequest("textDocument/hover", () => ({
  contents: { kind: "plaintext", value: `${state.identity}:${process.cwd()}` },
}))
connection.onRequest("shutdown", () => null)
connection.onNotification("exit", () => process.exit(0))
connection.listen()
