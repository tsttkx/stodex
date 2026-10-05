import { expect, test } from "bun:test"
import path from "node:path"
import { saveTuiSetting } from "../../src/cli/cmd/tui"
import { ConfigParse } from "../../src/config/parse"
import { tmpdir } from "../fixture/fixture"

test.each(['{"theme":', "[]", "null"])("TUI setting save preserves invalid configuration: %s", async (text) => {
  await using temp = await tmpdir()
  const file = Bun.file(path.join(temp.path, "tui.json"))
  await Bun.write(file, text)
  await expect(saveTuiSetting({ theme: "light" }, temp.path)).rejects.toThrow()
  expect(await file.text()).toBe(text)
})

test("TUI setting saves preserve independent simultaneous updates", async () => {
  await using temp = await tmpdir()
  const file = Bun.file(path.join(temp.path, "tui.json"))
  await Bun.write(file, JSON.stringify({ scroll_speed: 3 }))
  await Promise.all([
    saveTuiSetting({ theme: "light" }, temp.path),
    saveTuiSetting({ syntax_highlighting_disabled: true }, temp.path),
  ])
  expect(await file.json()).toEqual({ scroll_speed: 3, theme: "light", syntax_highlighting_disabled: true })
})

test("TUI setting save updates the effective JSONC file and preserves comments", async () => {
  await using temp = await tmpdir()
  const json = Bun.file(path.join(temp.path, "tui.json"))
  const jsonc = Bun.file(path.join(temp.path, "tui.jsonc"))
  await Bun.write(json, '{"theme":"dark","scroll_speed":3}')
  await Bun.write(
    jsonc,
    '{\n  // Keep user preferences\n  "theme": "dark-ansi",\n  "syntax_highlighting_disabled": true,\n}\n',
  )
  await saveTuiSetting({ theme: "light" }, temp.path)
  const saved = await jsonc.text()
  expect(ConfigParse.jsonc(saved, path.join(temp.path, "tui.jsonc"))).toEqual({ theme: "light", syntax_highlighting_disabled: true })
  expect(saved).toContain("// Keep user preferences")
  expect(await json.json()).toEqual({ theme: "dark", scroll_speed: 3 })
})
