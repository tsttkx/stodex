import { expect, test } from "bun:test"
import path from "node:path"
import { patchPluginConfig } from "../../src/plugin/install"
import { tmpdir } from "../fixture/fixture"

for (const operation of ["read", "write"] as const) {
  for (const reason of [new Error("denied"), "denied", null, undefined, { code: "EACCES" }]) {
    test(`plugin config ${operation} failure remains a failure for ${String(reason)}`, async () => {
      await using tmp = await tmpdir()
      const file = path.join(tmp.path, "stodex.jsonc")
      const content = '{"plugin":["existing@1.0.0"]}\n'
      await Bun.write(file, content)
      const result = await patchPluginConfig(
        {
          spec: "fixture@1.0.0",
          targets: [{ kind: "server" }],
          global: true,
          config: tmp.path,
          worktree: tmp.path,
          directory: tmp.path,
        },
        {
          // PatchDeps is the supported filesystem boundary; only the failing operation is injected.
          readText: (target) => (operation === "read" ? Promise.reject(reason) : Bun.file(target).text()),
          write: async (target, text) => {
            if (operation === "write") throw reason
            await Bun.write(target, text)
          },
          exists: (target) => Bun.file(target).exists(),
          files: () => [file],
        },
      )
      expect(result).toMatchObject({ ok: false, code: "patch_failed", error: reason })
      expect(await Bun.file(file).text()).toBe(content)
    })
  }
}
