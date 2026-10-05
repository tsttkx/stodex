import { expect, test } from "bun:test"
import { fileURLToPath } from "node:url"

async function run(args: string[]) {
  const source = await Bun.file(new URL("../script/credit-workspace.ts", import.meta.url)).text()
  const boundary = /^import .* from "\.\.\/src\/(?:billing|drizzle\/index|schema\/workspace\.sql)\.js"\r?\n/gm
  const imports = [...source.matchAll(boundary)]
  expect(imports).toHaveLength(3)
  // Execute the real entrypoint in an isolated process; replace only the database/credit boundary.
  const child = Bun.spawn([process.execPath, "-"], {
    cwd: fileURLToPath(new URL("../script", import.meta.url)),
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  })
  child.stdin.write(`
    process.argv = ${JSON.stringify([process.execPath, "credit-workspace.ts", ...args])}
    const Billing = { grantCredit: async (workspaceID, amount) => {
      console.log(JSON.stringify({ credit: workspaceID, amount: String(amount) }))
    } }
    const WorkspaceTable = { id: "id" }
    const eq = (_, value) => value
    const Database = { use: async (fn) => fn({ select: () => ({ from: () => ({ where: async (id) => {
      console.log(JSON.stringify({ lookup: id }))
      if (id === "wrk_failure") throw new Error("Fixture database unavailable")
      return id === "wrk_missing" ? [] : [{ id }]
    } }) }) }) }
    ${source.replace(boundary, "")}
  `)
  child.stdin.end()
  const [code, output, error] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ])
  return {
    code,
    output,
    error,
    credits: output
      .split("\n")
      .filter((line) => line.startsWith('{"credit":'))
      .map((line) => JSON.parse(line) as { credit: string; amount: string }),
  }
}

test.each([
  "20junk",
  "20.5 USD",
  "1e",
  "Infinity",
  "+Infinity",
  "1e309",
  "NaN",
  "",
  " ",
  "0",
  "-1",
  "0x10",
  "0b10",
  "1e308",
  "90071992.54740993",
  "90071993",
  "0.000000001",
])("credit-workspace rejects invalid amount %j without applying credit", async (amount) => {
  const result = await run(["wrk_fixture", amount])
  expect(result.code).toBe(1)
  expect(result.credits).toEqual([])
  expect(result.error).toMatch(/Usage:|positive number/)
})

test.each(["20", "20.5", ".25", "+20", "2e1", " 20.50 ", "0.00000001", "1.23456789", "90071992.54"])(
  "credit-workspace preserves valid decimal amount %j",
  async (amount) => {
    const result = await run(["wrk_fixture", amount])
    expect(result.code).toBe(0)
    expect(result.error).toBe("")
    expect(result.credits).toEqual([{ credit: "wrk_fixture", amount: String(Number(amount)) }])
  },
)

test.each([[], ["wrk_fixture"], ["wrk_missing", "20"], ["wrk_failure", "20"]])(
  "credit-workspace does not grant credit when workspace input or lookup fails: %j",
  async (...args) => {
    const result = await run(args)
    expect(result.code).toBe(1)
    expect(result.credits).toEqual([])
    expect(result.error).not.toBe("")
  },
)
