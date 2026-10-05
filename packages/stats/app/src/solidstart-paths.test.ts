import { expect, test } from "bun:test"
import path from "node:path"
import { solidStart } from "@solidjs/start/config"
import { normalizePath, resolveConfig, transformWithEsbuild, type PluginOption } from "vite"

test("SolidStart entry definitions remain valid JavaScript on Windows", async () => {
  const config = await resolveConfig({ configFile: false, plugins: [solidStart() as PluginOption] }, "serve")
  const app = config.define?.["import.meta.env.START_APP_ENTRY"]
  const client = config.define?.["import.meta.env.START_CLIENT_ENTRY"]
  expect(JSON.parse(app)).toBe(normalizePath(path.resolve("src/app.tsx")))
  expect(JSON.parse(client)).toBe("./src/entry-client.tsx")
  const transformed = await transformWithEsbuild("export default import.meta.env.START_APP_ENTRY", "entry.js", {
    define: config.define,
  })
  expect(transformed.code).toContain("/src/app.tsx")
}, 30_000)
