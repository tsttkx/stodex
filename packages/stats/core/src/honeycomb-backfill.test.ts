import { expect, test } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import os from "node:os"
import path from "node:path"

test.each([
  { value: '"unfinished', valid: false },
  { value: '"unfinished\nsecond line', valid: false },
  { value: '"shared, quoted"', valid: true },
  { value: '"shared ""quoted"" model"', valid: true },
  { value: '"shared\nmultiline"', valid: true },
])(
  "backfill CSV validates quoted fields before a dry-run import: $value",
  async ({ value, valid }) => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "stodex-backfill-review-"))
    try {
      const file = path.join(directory, "input.csv")
      await Bun.write(file, `date,tier,stat_provider_2,stat_model_2\r\n2024-01-01,Go,custom,${value}`)
      const child = Bun.spawn(
        [
          process.execPath,
          path.join(import.meta.dir, "honeycomb-backfill.ts"),
          "import",
          "--dry-run",
          "--model-day",
          file,
        ],
        {
          stdout: "pipe",
          stderr: "pipe",
        },
      )
      const [exit, output, error] = await Promise.all([
        child.exited,
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
      ])
      expect(exit).toBe(valid ? 0 : 1)
      if (valid) {
        expect(JSON.parse(output)).toMatchObject({ modelRows: 2, dryRun: true })
        return
      }
      expect(error).toContain("Unterminated quoted CSV field")
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  },
  30_000,
)
