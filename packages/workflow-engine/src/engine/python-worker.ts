import { WASI, type WASIFS } from "@runno/wasi"
import python from "@runno/sandbox/python.wasm" with { type: "file" }
import library from "@runno/sandbox/python.tar.gz" with { type: "file" }
import jinja from "./assets/jinja2-3.1.6-markupsafe-3.0.3.zip" with { type: "file" }

declare const self: {
  onmessage: (event: MessageEvent<{ source: string; inputs: string; language: string }>) => void
  postMessage: (value: { ready?: boolean; result?: unknown; error?: string }) => void
}

self.onmessage = async ({ data }) => {
  try {
    const timestamps = { access: new Date(0), change: new Date(0), modification: new Date(0) }
    const fs: WASIFS = Object.create(null)
    const files = await new Bun.Archive(await Bun.file(library).arrayBuffer()).files()
    for (const [path, file] of files) {
      fs["/" + path] = { path: "/" + path, mode: "binary", content: new Uint8Array(await file.arrayBuffer()), timestamps }
    }
    const template = data.language === "jinja2"
    if (template) fs["/jinja.zip"] = { path: "/jinja.zip", mode: "binary", content: await Bun.file(jinja).bytes(), timestamps }
    const program = data.language === "python3-validate"
      ? 'import ast, json\ntree = ast.parse(open("/source").read(), filename="<node>")\n' +
        'assert any(isinstance(node, ast.FunctionDef) and node.name == "main" for node in tree.body), "Python nodes require def main(...); put source code in prompt and bind arguments in config.references"\nresult = True'
      : template
      ? 'import sys, json\nsys.path.insert(0,"/jinja.zip")\nfrom jinja2.sandbox import SandboxedEnvironment\n' +
        'result = SandboxedEnvironment().from_string(open("/template").read()).render(**json.load(open("/inputs")))'
      : 'import json, base64\nnamespace = {"json": json, "base64": base64, "__name__": "__main__"}\nexec(compile(open("/source").read(), "<node>", "exec"), namespace)\n' +
        'result = namespace["main"](**json.load(open("/inputs")))'
    for (const [path, content] of Object.entries({
      "/main.py": program + '\nprint("\\x1e" + json.dumps(result, allow_nan=False, ensure_ascii=False))',
      [template ? "/template" : "/source"]: data.source,
      "/inputs": data.inputs,
    })) fs[path] = { path, content, mode: "string", timestamps }
    let output = ""
    let errors = ""
    const wasi = new WASI({
      fs, args: ["python", "-B", "/main.py"], env: {}, stdin: () => null,
      stdout: value => { if (output.length + value.length > 256_000) throw new Error("Python output exceeds 256,000 characters"); output += value },
      stderr: value => { errors = (errors + value).slice(-4096) },
    })
    const imports = wasi.getImportObject()
    // Only the bundled interpreter, its library and the copied inputs are mounted.
    // Keep that virtual filesystem read-only as well, so writes cannot allocate unbounded host buffers.
    for (const api of Object.values(imports)) {
      const write = api.fd_write
      api.fd_write = (fd: number, iovs: number, length: number, written: number) =>
        fd === 1 || fd === 2 ? write.call(api, fd, iovs, length, written) : 76
      for (const name of ["path_create_directory", "path_link", "path_rename", "path_symlink", "fd_allocate", "fd_filestat_set_size", "fd_pwrite"])
        Reflect.set(api, name, () => 76)
    }
    const binary = await boundedInterpreter()
    const instance = await WebAssembly.instantiate(binary, imports)
    self.postMessage({ ready: true })
    const result = wasi.start(instance)
    if (result.exitCode !== 0) throw new Error(errors.trim() || "Python exited with code " + result.exitCode)
    const marker = output.lastIndexOf("\x1e")
    if (marker < 0) throw new Error("The node did not return a JSON result")
    self.postMessage({ result: JSON.parse(output.slice(marker + 1)) })
  } catch (error) {
    self.postMessage({ error: error instanceof Error ? error.message : String(error) })
  }
}

// The upstream command declares one unbounded 10 MiB memory. Preserve its
// minimum and supply a 64 MiB maximum before the engine instantiates it.
async function boundedInterpreter() {
  const bytes = await Bun.file(python).bytes()
  let at = 8
  while (at < bytes.length) {
    const id = bytes[at++]!
    const start = at
    let size = 0
    let shift = 0
    do {
      const part = bytes[at++]!
      size += (part & 127) * 2 ** shift
      if (part < 128) break
      shift += 7
    } while (shift < 35)
    if (id === 5) {
      if (size !== 4 || bytes[at] !== 1 || bytes[at + 1] !== 0 || bytes[at + 2] !== 160 || bytes[at + 3] !== 1)
        throw new Error("Unexpected Python interpreter memory declaration")
      const memory = Uint8Array.of(6, 1, 1, 160, 1, 128, 8)
      const next = new Uint8Array(start + memory.length + bytes.length - at - size)
      next.set(bytes.subarray(0, start))
      next.set(memory, start)
      next.set(bytes.subarray(at + size), start + memory.length)
      return next
    }
    at += size
  }
  throw new Error("Python interpreter memory was not found")
}
