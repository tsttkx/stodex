import { test, expect } from "bun:test"
import path from "node:path"
import { mkdir, realpath, symlink } from "node:fs/promises"
import { contractTypes } from "../../script/fixtures/workflow-benchmark/contract-types"
import { tmpdir } from "../fixture/fixture"

const specification = [{ group: "commerce", name: "payments", columns: ["id", "external_ref"] }]
const source = 'import {sqliteTable,integer,text} from "drizzle-orm/sqlite-core"; export const payments = sqliteTable("payments", {id:integer("id").primaryKey(), external_ref:text("external_ref")});'

test("public type contract rejects invalid paths, empty and duplicate definitions", () => {
  expect(() => contractTypes([])).toThrow()
  expect(() => contractTypes([...specification, ...specification])).toThrow()
  for (const patch of [{ group: "../escape" }, { name: 'bad"name' }, { columns: [] }, { columns: ["id", "id"] }, { columns: ["id", "bad\nname"] }])
    expect(() => contractTypes([{ ...specification[0]!, ...patch }])).toThrow()
})

test("type contracts group only their declared modules and are deterministic", () => {
  const result = contractTypes([...specification, { group: "identity", name: "users", columns: ["id"] }])
  expect(result.map((entry) => entry.file)).toEqual(["api-contract.commerce.ts", "api-contract.identity.ts"])
  expect(result[0]!.text).not.toContain("users")
  expect(result[1]!.text).not.toContain("payments")
  expect(contractTypes(specification)).toEqual(contractTypes(specification))
})

test("real compiler catches public API drift without running application code", async () => {
  await using directory = await tmpdir()
  await mkdir(path.join(directory.path, "src/schema"), { recursive: true })
  await symlink(await realpath(path.join(import.meta.dir, "../../node_modules")), path.join(directory.path, "node_modules"), "junction")
  await Bun.write(path.join(directory.path, "package.json"), JSON.stringify({ type: "module", scripts: { typecheck: "tsgo --noEmit --singleThreaded" } }))
  await Bun.write(path.join(directory.path, "tsconfig.json"), JSON.stringify({ compilerOptions: { strict: true, target: "ESNext", module: "ESNext", moduleResolution: "Bundler", skipLibCheck: true, types: [], allowImportingTsExtensions: true }, include: ["src/**/*.ts", "support/**/*.ts"] }))
  for (const entry of contractTypes(specification)) await Bun.write(path.join(directory.path, "support", entry.file), entry.text)
  for (const entry of [
    { name: "correct", text: source, valid: true },
    { name: "missing export", text: source.replace("export const payments", "export const other"), valid: false },
    { name: "camelCase property", text: source.replace("external_ref:text", "externalRef:text"), valid: false },
    { name: "wrong SQL table", text: source.replace('sqliteTable("payments"', 'sqliteTable("other"'), valid: false },
    // Column SQL names are not literal types in all supported Drizzle versions.
    // The original runtime API check must remain authoritative for this case.
    { name: "SQL column mapping is outside static scope", text: source.replace('text("external_ref")', 'text("other")'), valid: true },
    { name: "extra property", text: source.replace('external_ref:text', 'extra:text("extra"),external_ref:text'), valid: false },
    { name: "untyped export", text: source.replace("const payments =", "const payments: any ="), valid: false },
    { name: "restored", text: source, valid: true },
  ]) {
    await Bun.write(path.join(directory.path, "src/schema/commerce.ts"), entry.text + '\nthrow new Error("must not execute during typecheck")')
    const child = Bun.spawn([process.execPath, "run", "typecheck"], { cwd: directory.path, stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout: 20_000 })
    const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited])
    expect(child.signalCode, entry.name).toBeNull()
    expect(code === 0, `${entry.name}: ${stdout}\n${stderr}`).toBe(entry.valid)
    if (!entry.valid) expect(stdout + stderr, entry.name).toContain("support/api-contract.commerce.ts")
  }
}, 120_000)
