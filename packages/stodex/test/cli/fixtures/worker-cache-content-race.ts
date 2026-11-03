import assert from "node:assert/strict"
import fs from "node:fs/promises"
import { pathToFileURL } from "node:url"

const [mode, input, output, manifest] = process.argv.slice(2)
const marker = `${input}.closed`
const shim = `${input}.fs.ts`
// Delegate to a real handle. Delay just the selected filesystem change until
// close, when an earlier digest alone would incorrectly validate the build.
await Bun.write(shim, `
  import fs from "node:fs/promises";
  export const lstat = fs.lstat;
  export async function open(filename, flags) {
    const handle = await fs.open(filename, flags);
    if (filename !== ${JSON.stringify(input)}) return handle;
    return {
      stat: handle.stat.bind(handle),
      readFile: () => ${mode === "read-error" ? 'Promise.reject(new Error("read failed"))' : 'handle.readFile()'},
      async close() {
        await handle.close();
        await fs.writeFile(${JSON.stringify(marker)}, "closed");
        ${mode === "replace-input" ? `await fs.rename(filename, filename + ".old"); await fs.writeFile(filename, 'console.log("modified")');` : ""}
        ${mode === "touch-output" ? `await fs.utimes(${JSON.stringify(output)}, 1000, 1000);` : ""}
      }
    };
  }
`)
Bun.plugin({ name: "worker-cache-content-race", setup(build) {
  build.onLoad({ filter: /[\\/]src[\\/]cli[\\/]tui[\\/]worker-cache\.ts$/ }, async args => ({
    contents: (await Bun.file(args.path).text()).replace('"node:fs/promises"', JSON.stringify(pathToFileURL(shim!).href)),
    loader: "ts",
  }))
} })
const { cachedWorker } = await import("../../../src/cli/tui/worker-cache")
assert.equal(await cachedWorker(pathToFileURL(manifest!)), undefined)
assert.equal(await fs.readFile(marker, "utf8"), "closed")
console.log("CONTENT_RACE_OK")
