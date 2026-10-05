import { expect, test } from "bun:test"
import path from "node:path"
import { mkdir, symlink } from "node:fs/promises"
import { tmpdir } from "../fixture/fixture"
import { scopedVerificationInputs } from "../../src/tool/coordinator-input-scope"
import { runVerificationWorkspace } from "../../script/fixtures/workflow-benchmark/verification-workspace"

test("an actual verification copy excludes unrelated outputs while a sibling changes and verifies", async () => {
  await using dir = await tmpdir()
  const app = path.join(dir.path, "app")
  const scratch = path.join(dir.path, "artifacts/a/scratch")
  const other = path.join(dir.path, "artifacts/b/scratch")
  await Promise.all([path.join(app, "node_modules"), scratch, other].map(file => mkdir(file, { recursive: true })))
  await Bun.write(path.join(app, "a.ts"), "export const value=7")
  await Bun.write(path.join(app, "b.ts"), "export const value=1")
  const inputScope = { files: ["a.ts"], allowed: ["a.ts", "b.ts"] }
  const ready = path.join(scratch, "ready")
  const proceed = path.join(scratch, "proceed")
  const result = runVerificationWorkspace(app, scratch, ["--eval", `import assert from 'node:assert/strict'; import {value} from './a'; await Bun.write(${JSON.stringify(ready)},'ready'); const end=Date.now()+10000; while(!(await Bun.file(${JSON.stringify(proceed)}).exists())){assert.ok(Date.now()<end);await Bun.sleep(10)} assert.equal(value,7); assert.equal(await Bun.file('b.ts').exists(),false);`], 15000, true, false, [], inputScope)
  const deadline = Date.now() + 10000
  while (!(await Bun.file(ready).exists())) { expect(Date.now()).toBeLessThan(deadline); await Bun.sleep(10) }
  await Bun.write(path.join(app, "b.ts"), "export const value=2")
  const sibling = await runVerificationWorkspace(app, other, ["--eval", "import assert from 'node:assert/strict'; import {value} from './b'; assert.equal(value,2); assert.equal(await Bun.file('a.ts').exists(),false)"], 10000, true, false, [], { files: ["b.ts"], allowed: inputScope.allowed })
  await Bun.write(proceed, "proceed")
  const first = await result
  expect(first.exitCode).toBe(0)
  expect(sibling.exitCode).toBe(0)
  expect(first.sourceUnchanged).toBe(true)
  expect(first.copyInputsUnchanged).toBe(true)
  expect(first.inputScope).toEqual(inputScope)
  const forbidden = await runVerificationWorkspace(app, scratch, ["--eval", "await import('./b.ts')"], 10000, true, false, [], inputScope)
  expect(forbidden.commandExitCode).not.toBe(0)
  expect(forbidden.exitCode).not.toBe(0)
}, 30000)

test("native verification still rejects changes to owned inputs and required dependencies", async () => {
  await using dir = await tmpdir()
  const app = path.join(dir.path, "app")
  const scratch = path.join(dir.path, "artifacts/a/scratch")
  await Promise.all([path.join(app, "node_modules"), scratch].map(file => mkdir(file, { recursive: true })))
  await Bun.write(path.join(app, "a.ts"), "export const value=7")
  await Bun.write(path.join(app, "dependency.ts"), "export const parent=1")
  for (const target of ["a.ts", "dependency.ts"]) {
    const receipt = await runVerificationWorkspace(app, scratch, ["--eval", `await Bun.write(${JSON.stringify(path.join(app, target))},${JSON.stringify(target)})`], 10000, true, false, [], { files: ["a.ts", "dependency.ts"], allowed: ["a.ts", "dependency.ts"] })
    expect(receipt.commandExitCode).toBe(0)
    expect(receipt.exitCode).toBe(1)
    expect(receipt.status).toBe("source_changed")
    expect(receipt.sourceChanges.changed.map(entry => entry.file)).toEqual([target])
  }
})

test("scope refuses missing, duplicate, undeclared, escaped and linked inputs", async () => {
  await using dir = await tmpdir()
  await Bun.write(path.join(dir.path, "a.ts"), "export const value=7")
  const scope = { files: ["a.ts"], allowed: ["a.ts", "future/"] }
  expect(await scopedVerificationInputs(dir.path, scope)).toHaveLength(1)
  await Bun.write(path.join(dir.path, "future/generated.sql"), "select 1")
  expect(await scopedVerificationInputs(dir.path, scope)).toHaveLength(1)
  await expect(scopedVerificationInputs(dir.path, { ...scope, files: ["a.ts", "missing.ts"], allowed: [...scope.allowed, "missing.ts"] })).rejects.toThrow("missing required")
  await expect(scopedVerificationInputs(dir.path, { ...scope, files: ["a.ts", "a.ts"] })).rejects.toThrow("Duplicate")
  await expect(scopedVerificationInputs(dir.path, { ...scope, files: ["../a.ts"] })).rejects.toThrow("canonical relative")
  await Bun.write(path.join(dir.path, "hidden.ts"), "export const hidden=1")
  await expect(scopedVerificationInputs(dir.path, scope)).rejects.toThrow("Undeclared")
  await using linked = await tmpdir()
  await symlink(dir.path, path.join(linked.path, "src"), process.platform === "win32" ? "junction" : "dir")
  await expect(scopedVerificationInputs(linked.path, { files: ["src/a.ts"], allowed: ["src/"] })).rejects.toThrow("must not be a link")
})
