import { expect, test } from "bun:test"
import path from "node:path"

async function run(scenario: string, exitCode = 0) {
  const child = Bun.spawn([process.execPath, path.join(import.meta.dir, "../fixtures/upgrade-boundary.ts"), scenario], {
    cwd: path.join(import.meta.dir, "../.."),
    stdout: "pipe",
    stderr: "pipe",
  })
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ])
  expect(code, stderr).toBe(exitCode)
  return JSON.parse(stdout) as unknown[][]
}

test("cancelling unknown installation exits before checking or installing updates", async () => {
  expect(await run("manual-cancel")).toEqual([])
})

test("unknown installation confirmation uses the explicitly chosen installer", async () => {
  expect(await run("manual-unknown-accept")).toEqual([
    ["latest", "pnpm"],
    ["upgrade", "pnpm", "2.0.2"],
  ])
})

test("cancelling installer selection skips all update work", async () => {
  expect(await run("manual-unknown-cancel")).toEqual([])
})

test("manual upgrade resolves the version for the explicitly selected installer", async () => {
  expect(await run("manual-method")).toEqual([
    ["latest", "yarn"],
    ["upgrade", "yarn", "2.0.2"],
  ])
})

for (const scenario of ["manual-failure", "manual-unexpected-failure"]) {
  test(`manual upgrade reports installer failure to scripts: ${scenario}`, async () => {
    expect(await run(scenario, 1)).toEqual([
      ["latest", "npm"],
      ["upgrade", "npm", "2.0.2"],
    ])
  })
}

test("automatic upgrades do not downgrade an existing installation", async () => {
  expect(await run("auto-older")).toEqual([["latest", "npm"]])
})

test("automatic upgrades reject invalid remote versions", async () => {
  expect(await run("auto-invalid")).toEqual([["latest", "npm"]])
})

test("automatic patch upgrades still run for a newer valid release", async () => {
  expect(await run("auto-newer")).toContainEqual(["upgrade", "npm", "2.0.2"])
})
