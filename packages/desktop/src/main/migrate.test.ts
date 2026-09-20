import { expect, test } from "bun:test"

test("migration skips invalid data, preserves existing values, and completes other files", async () => {
  // Isolate Electron module replacements from the other main-process tests.
  const child = Bun.spawn([process.execPath, "--eval", `
    import { expect, mock } from "bun:test"
    import { mkdtemp, mkdir, rm } from "node:fs/promises"
    import { tmpdir } from "node:os"
    import { join } from "node:path"
    const root = await mkdtemp(join(tmpdir(), "stodex-migration-"))
    process.env.APPDATA = root
    process.env.XDG_DATA_HOME = root
    mock.module("node:os", () => ({ homedir: () => root }))
    mock.module("electron", () => ({ app: { isPackaged: false } }))
    mock.module("electron-log/main.js", () => ({ default: { log() {}, warn() {} } }))
    const stores = new Map()
    const getStore = (name = "opencode.settings") => {
      if (!stores.has(name)) stores.set(name, new Map())
      return stores.get(name)
    }
    mock.module(${JSON.stringify(new URL("./store.ts", import.meta.url).href)}, () => ({ getStore }))
    try {
      const dir = process.platform === "darwin"
        ? join(root, "Library", "Application Support", "ai.opencode.desktop.dev")
        : join(root, "ai.opencode.desktop.dev")
      await mkdir(dir, { recursive: true })
      const invalid = ["null", "[]", "false", "42", '"text"', "{"]
      await Promise.all(invalid.map((value, i) => Bun.write(join(dir, "invalid-" + i + ".dat"), value)))
      await Bun.write(join(dir, "opencode.settings.dat"), JSON.stringify({ existing: "old", imported: true }))
      await Bun.write(join(dir, "default.dat"), JSON.stringify({ draft: "saved" }))
      getStore().set("existing", "current")
      const { migrate } = await import(${JSON.stringify(new URL("./migrate.ts", import.meta.url).href)})
      migrate()
      expect(getStore().get("existing")).toBe("current")
      expect(getStore().get("imported")).toBe(true)
      expect(getStore().get("tauriMigrated")).toBe(true)
      expect(getStore("default.dat").get("draft")).toBe("saved")
      expect([...stores.keys()].filter(name => name.startsWith("invalid-"))).toEqual([])
      await Bun.write(join(dir, "default.dat"), JSON.stringify({ extra: "late" }))
      migrate()
      expect(getStore("default.dat").has("extra")).toBe(false)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  `], { stdout: "pipe", stderr: "pipe" })
  const [code, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ])
  expect({ code, stdout, stderr }).toEqual({ code: 0, stdout: "", stderr: "" })
}, 15_000)
