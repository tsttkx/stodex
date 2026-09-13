import { expect, test } from "bun:test"
import path from "node:path"
import { fileURLToPath } from "node:url"
import ts from "typescript"

test("the TUI package exposes its public contract while Bun retains the actual runtime entrypoint", () => {
  const caller = fileURLToPath(new URL("../../../src/cli/tui/layer.ts", import.meta.url))
  const resolved = ts.resolveModuleName(
    "@opencode-ai/tui",
    caller,
    {
      module: ts.ModuleKind.ESNext,
      moduleResolution: ts.ModuleResolutionKind.Bundler,
    },
    ts.sys,
  ).resolvedModule
  expect(resolved?.resolvedFileName.replaceAll("\\", "/")).toEndWith("/tui/src-ink/public/entrypoint.d.ts")
  expect(resolved?.isExternalLibraryImport).toBe(true)
  expect(fileURLToPath(import.meta.resolve("@opencode-ai/tui"))).toBe(
    path.resolve(import.meta.dir, "../../../../tui/src-ink/index.tsx"),
  )
})
