import { expect, test } from "bun:test"
import path from "node:path"
import { localUI } from "../../src/server/shared/ui"
import { tmpdir } from "../fixture/fixture"

test("maps a local Web build independently of the current workspace", async () => {
  await using dir = await tmpdir()
  const output = path.join(dir.path, "app", "dist")
  await Bun.write(path.join(output, "index.html"), "<html>Stodex local Web</html>")
  await Bun.write(path.join(output, "assets", "main.js"), "console.log('local Web')")
  await Bun.write(path.join(output, "assets", "main.js.map"), "private source map")
  await Bun.write(path.join(dir.path, "outside.txt"), "outside the Web build")
  const files = await localUI(output)
  expect(files).toEqual({
    "index.html": path.join(output, "index.html"),
    "assets/main.js": path.join(output, "assets", "main.js"),
  })
  expect(await Bun.file(files!["index.html"]!).text()).toBe("<html>Stodex local Web</html>")
})

test("does not publish an absent or incomplete local Web build", async () => {
  await using dir = await tmpdir()
  expect(await localUI(path.join(dir.path, "missing"))).toBeNull()
  await Bun.write(path.join(dir.path, "assets", "main.js"), "incomplete build")
  expect(await localUI(dir.path)).toBeNull()
})
