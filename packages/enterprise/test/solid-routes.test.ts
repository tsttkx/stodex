import { expect, test } from "bun:test"

const { SolidStartClientFileRouter, SolidStartServerFileRouter } = await import(
  new URL("./fs-router.js", import.meta.resolve("@solidjs/start/config")).href
)

for (const Router of [SolidStartClientFileRouter, SolidStartServerFileRouter]) {
  for (const directory of ["D:\\workspace\\src\\routes", "/workspace/src/routes"]) {
    const separator = directory.startsWith("D:") ? "\\" : "/"
    const router = new Router({ dir: directory, extensions: ["tsx", "ts"] })
    test(`${Router.name} preserves nested dynamic URLs for ${separator} paths`, () => {
      expect(router.toPath([directory, "share", "[shareID].tsx"].join(separator))).toBe("/share/:shareID")
      expect(router.toPath([directory, "api", "[...path].ts"].join(separator))).toBe("/api/*path")
    })
    test(`${Router.name} preserves index and optional parameters for ${separator} paths`, () => {
      expect(router.toPath([directory, "share", "index.tsx"].join(separator))).toBe("/share/")
      expect(router.toPath([directory, "share", "[[id]].tsx"].join(separator))).toBe("/share/:id?")
      expect(router.toPath([directory, "index.tsx"].join(separator))).toBe("/")
    })
  }
}
