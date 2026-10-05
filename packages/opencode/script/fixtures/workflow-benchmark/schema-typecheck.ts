import path from "node:path"

const group = process.argv[2]
if (!group || !["identity", "stock", "commerce", "operations"].includes(group))
  throw new Error("Expected a schema group")
const app = path.resolve(import.meta.dir, "..")
const config = path.join(app, ".checks", `typecheck-${group}-${crypto.randomUUID()}.json`)
await Bun.write(
  config,
  JSON.stringify({
    extends: path.join(app, "tsconfig.json"),
    files: [
      path.join(app, `src/schema/${group}.ts`),
      path.join(app, `test/${group}.test.ts`),
      path.join(app, "support/schema.ts"),
    ],
    include: [],
  }),
)
const child = Bun.spawn([process.execPath, "run", "typecheck", "--project", config], {
  cwd: app,
  stdout: "inherit",
  stderr: "inherit",
})
process.exit(await child.exited)
