import { expect, test } from "bun:test"
import path from "node:path"
import { createPlugTask } from "../../src/cli/cmd/plug"
import { patchPluginConfig } from "../../src/plugin/install"
import { tmpdir } from "../fixture/fixture"

for (const source of [
  "null",
  "[]",
  "42",
  '"text"',
  '{"plugin": {"keep": true}}',
  '{"plugin": null}',
  '{"plugin": "existing"}',
]) {
  test(`plugin installation preserves unsupported config structure: ${source}`, async () => {
    await using tmp = await tmpdir()
    const file = path.join(tmp.path, "stodex.jsonc")
    const content = `// retain this config\n${source}\n`
    await Bun.write(file, content)
    const result = await patchPluginConfig({
      spec: "fixture@1.0.0",
      targets: [{ kind: "server" }],
      global: true,
      config: tmp.path,
      worktree: tmp.path,
      directory: tmp.path,
    })
    expect(await Bun.file(file).text()).toBe(content)
    expect(result.ok).toBe(false)
  })
}

test("the plugin CLI task reports a config error without claiming installation success", async () => {
  await using tmp = await tmpdir()
  const file = path.join(tmp.path, "stodex.jsonc")
  const plugin = path.join(tmp.path, "plugin", "package.json")
  const content = '{"plugin":{"preserve":true},"model":"keep"}\n'
  await Bun.write(file, content)
  await Bun.write(plugin, '{"name":"fixture","main":"./index.js"}')
  const errors: string[] = []
  const successes: string[] = []
  const run = createPlugTask(
    { mod: "fixture@1.0.0", global: true },
    {
      spinner: () => ({ start() {}, stop() {} }),
      log: { error: (message) => errors.push(message), info() {}, success: (message) => successes.push(message) },
      resolve: async () => path.dirname(plugin),
      readText: (target) => Bun.file(target).text(),
      write: async (target, text) => {
        await Bun.write(target, text)
      },
      exists: (target) => Bun.file(target).exists(),
      files: () => [file],
      global: tmp.path,
    },
  )
  expect(await run({ directory: tmp.path, worktree: tmp.path })).toBe(false)
  expect(errors).toHaveLength(1)
  expect(errors[0]).toContain("Invalid config")
  expect(successes).toEqual([])
  expect(await Bun.file(file).text()).toBe(content)
})

test("invalid TUI plugin config remains unchanged", async () => {
  await using tmp = await tmpdir()
  const file = path.join(tmp.path, "tui.jsonc")
  const content = '{"plugin":{"preserve":true},"theme":"keep"}\n'
  await Bun.write(file, content)
  const result = await patchPluginConfig({
    spec: "fixture@1.0.0",
    targets: [{ kind: "tui" }],
    global: true,
    config: tmp.path,
    worktree: tmp.path,
    directory: tmp.path,
  })
  expect(result).toMatchObject({ ok: false, code: "patch_failed", kind: "tui" })
  expect(await Bun.file(file).text()).toBe(content)
})
