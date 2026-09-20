import { expect, test } from "bun:test"
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"

test("bundle collection excludes its own output directory and can run again", async () => {
  const root = await mkdtemp(join(tmpdir(), "stodex-bundles-"))
  try {
    await mkdir(join(root, "dist", "nested"), { recursive: true })
    await writeFile(join(root, "dist", "installer.exe"), "installer")
    await writeFile(join(root, "dist", "nested", "manifest.json"), "{}")
    for (const run of [0, 1]) {
      const child = Bun.spawn([process.execPath, fileURLToPath(new URL("./copy-bundles.ts", import.meta.url))], {
        cwd: root,
        env: { ...process.env, RUST_TARGET: "x86_64-pc-windows-msvc" },
        stdout: "pipe",
        stderr: "pipe",
      })
      const [code, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()])
      expect({ run, code, stderr }).toEqual({ run, code: 0, stderr: "" })
      expect((await readdir(join(root, "dist", "bundles"))).sort()).toEqual(["installer.exe", "nested"])
      expect(await readFile(join(root, "dist", "bundles", "installer.exe"), "utf8")).toBe("installer")
      expect(await readFile(join(root, "dist", "bundles", "nested", "manifest.json"), "utf8")).toBe("{}")
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}, 15_000)
