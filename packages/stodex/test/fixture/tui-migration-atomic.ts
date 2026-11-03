import assert from "node:assert/strict"
import fs from "node:fs/promises"
import path from "node:path"
import { pathToFileURL } from "node:url"
import { plugin } from "bun"
import { parse } from "jsonc-parser"
import { state } from "./tui-migration-filesystem"

state.mode = process.argv[2]
const directory = process.argv[3]
state.source = path.join(directory, "stodex.jsonc")
state.target = path.join(directory, "tui.json")
const source = '{\n  // Keep model comments\n  "model": "fixture/model",\n  "theme": "dark",\n  "keybinds": {"leader":"ctrl+x"},\n  "tui": {"scroll_speed": 3},\n  "custom": {"nested": true},\n}\n'
await fs.writeFile(state.source, source, { mode: 0o640 })
const originalMode = (await fs.stat(state.source)).mode & 0o7777
const backup = `${state.source}.tui-migration.bak`
if (state.mode === "existing-target") await fs.writeFile(state.target, '{"theme":"existing"}')
if (state.mode === "existing-backup") await fs.writeFile(backup, "original backup retained")
if (state.mode === "symlink") {
  const actual = path.join(directory, "actual-config.jsonc")
  await fs.rename(state.source, actual)
  await fs.symlink(actual, state.source, "file")
}
if (state.mode === "junction") {
  const actual = path.join(directory, "actual")
  const linked = path.join(directory, "linked")
  await fs.mkdir(actual)
  await fs.rename(state.source, path.join(actual, "stodex.jsonc"))
  await fs.symlink(actual, linked, process.platform === "win32" ? "junction" : "dir")
  state.source = path.join(linked, "stodex.jsonc")
  state.target = path.join(linked, "tui.json")
}
const adapter = JSON.stringify(pathToFileURL(path.join(import.meta.dir, "tui-migration-filesystem.ts")).href)
plugin({
  name: "tui-migration-real-filesystem-boundary",
  setup(build) {
    build.onLoad({ filter: /stodex[\\/]src[\\/]config[\\/]tui-migrate\.ts$/ }, async (args) => ({
      contents: (await Bun.file(process.env.STODEX_TEST_MIGRATION_BEFORE ?? args.path).text())
        .replace('import fs from "node:fs/promises"', `import fs from ${adapter}`),
      loader: "ts",
    }))
    build.onLoad({ filter: /stodex[\\/]src[\\/]util[\\/]filesystem\.ts$/ }, async (args) => ({
      contents: (await Bun.file(args.path).text()).replace('from "fs/promises"', `from ${adapter}`),
      loader: "ts",
    }))
  },
})
const { migrateTuiConfig } = await import("../../src/config/tui-migrate")
const pending = migrateTuiConfig({ cwd: path.dirname(state.source), directories: [] })
if (state.mode === "source-visible" || state.mode === "target-visible") {
  try {
    await state.entered.promise
    if (state.mode === "source-visible") {
      assert.equal(await fs.readFile(state.source, "utf8"), source, "readers must retain complete original JSONC until replacement")
    } else {
      assert.equal(await Bun.file(state.target).exists(), false, "target must not appear before its complete contents are ready")
    }
  } finally {
    state.release.resolve()
    await pending
  }
} else await pending

const current = await fs.readFile(state.source, "utf8")
if (state.mode === "existing-target" || state.mode === "target-race") {
  assert.equal(current, source)
  assert.equal(parse(await fs.readFile(state.target, "utf8")).theme, state.mode === "target-race" ? "concurrent-winner" : "existing")
  assert.equal(await Bun.file(backup).exists(), false)
} else if (state.mode === "source-edit") {
  assert.deepEqual(parse(current), { theme: "edited-theme", model: "edited/model", custom: { retained: true } })
} else if (state.mode === "rename-failure" || state.mode === "backup-failure") {
  assert.equal(current, source)
  assert.equal(await Bun.file(backup).exists(), state.mode !== "backup-failure")
} else {
  assert.deepEqual(parse(current), { model: "fixture/model", custom: { nested: true } })
  assert.ok(current.includes("// Keep model comments"))
  assert.equal((await fs.stat(state.source)).mode & 0o7777, originalMode)
  assert.deepEqual(parse(await fs.readFile(state.target, "utf8")), {
    $schema: "https://opencode.ai/tui.json", theme: "dark", keybinds: { leader: "ctrl+x" }, scroll_speed: 3,
  })
  const saved = await fs.readFile(`${state.source}.tui-migration.bak`, "utf8")
  assert.equal(saved, state.mode === "existing-backup" ? "original backup retained" :
    state.mode === "backup-race" ? "concurrent backup retained" : source)
  if (state.mode === "symlink") assert.ok((await fs.lstat(state.source)).isSymbolicLink())
  if (state.mode === "junction") assert.ok((await fs.lstat(path.dirname(state.source))).isSymbolicLink())
}
assert.ok(!(await fs.readdir(path.dirname(state.source))).some((name) => name.endsWith(".tui-migration.tmp")))
process.stdout.write(`TUI_MIGRATION_ATOMIC_OK ${state.mode}\n`)
