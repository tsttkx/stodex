import { afterAll, beforeAll, expect, mock, test } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import path from "node:path"
import { pathToFileURL } from "node:url"
import { state } from "./fixture/config-shell"

beforeAll(async () => {
  await mock.module("@opencode-ai/console-resource", () => ({ Resource: {} }))
})
afterAll(() => mock.restore())

async function run(name: string, output: string) {
  const directory = await mkdtemp(path.join(import.meta.dir, "../.tmp-config-script-"))
  const argv = process.argv
  state.directory = directory
  state.output = output
  state.writes.length = 0
  try {
    const input = await Bun.file(path.join(import.meta.dir, "../script", name)).text()
    if (!input.includes('import { $ } from "bun"')) throw new Error("Script shell boundary changed")
    const source = input
      .replace(
        'import { $ } from "bun"',
        `import { $ } from ${JSON.stringify(pathToFileURL(path.join(import.meta.dir, "fixture/config-shell.ts")).href)}`,
      )
      .replace(
        'import os from "os"',
        `import { os } from ${JSON.stringify(pathToFileURL(path.join(import.meta.dir, "fixture/config-shell.ts")).href)}`,
      )
      .replace(
        /from "\.\.\/src\/([^"]+)"/g,
        (_, module: string) =>
          `from ${JSON.stringify(pathToFileURL(path.join(import.meta.dir, "../src", module + ".ts")).href)}`,
      )
    const target = path.join(directory, name)
    await Bun.write(target, source)
    process.argv = [process.execPath, target, "fixture-stage"]
    await import(pathToFileURL(target).href)
    return [...state.writes]
  } finally {
    process.argv = argv
    await removeFixture(directory)
  }
}

async function removeFixture(directory: string) {
  // mkdtemp creates this dedicated direct child of the package; never remove an arbitrary script output path.
  if (
    path.dirname(directory) !== path.resolve(import.meta.dir, "..") ||
    !path.basename(directory).startsWith(".tmp-config-script-")
  ) {
    throw new Error("Unexpected test directory")
  }
  await rm(directory, { recursive: true, force: true })
}

function modelSecrets(value: string) {
  const size = Math.ceil(value.length / 30)
  return Array.from(
    { length: 30 },
    (_, index) => `ZEN_MODELS${index + 1}=${value.slice(index * size, (index + 1) * size)}`,
  ).join("\n")
}

function modelsFromEnv(value: string) {
  return JSON.parse(
    value
      .split("\n")
      .map((line) => line.slice(line.indexOf("=") + 2, -1).replaceAll('\\"', '"'))
      .join(""),
  )
}

test("pull-models copies and validates all thirty model chunks", async () => {
  const models = {
    zenModels: {},
    liteModels: {},
    providers: { fixture: { api: "http://localhost", apiKey: "key=with=equals" + "x".repeat(900) } },
  }
  const writes = await run("pull-models.ts", modelSecrets(JSON.stringify(models)))
  expect(writes).toHaveLength(1)
  expect(writes[0].split("\n")).toHaveLength(30)
  expect(modelsFromEnv(writes[0])).toEqual(models)
})

test.each(["pull-models.ts", "promote-models.ts", "update-models.ts"])(
  "%s accepts present empty trailing model chunks",
  async (name) => {
    const models = { zenModels: {}, liteModels: {}, providers: {} }
    const writes = await run(name, modelSecrets(JSON.stringify(models)))
    expect(writes).toHaveLength(1)
    expect(modelsFromEnv(writes[0])).toEqual(models)
  },
)

test.each(["pull-models.ts", "promote-models.ts", "update-models.ts"])(
  "%s rejects missing model chunks without writing secrets",
  async (name) => {
    const error = await run(name, "ZEN_MODELS1={}").catch((error: unknown) => error)
    expect(error).toBeInstanceOf(Error)
    expect(state.writes).toEqual([])
  },
)

test.each(["promote-limits.ts", "update-limits.ts"])(
  "%s retains equals signs and matches the exact secret name",
  async (name) => {
    const limits = {
      free: {
        dailyRequests: 100,
        dailyRequestsFallback: 50,
        promoTokens: 1000,
        checkHeaders: { "x-client": "build=v1=fixture" },
      },
      lite: { rollingLimit: 1, rollingWindow: 5, weeklyLimit: 2, monthlyLimit: 3 },
      black: Object.fromEntries(
        ["20", "100", "200"].map((plan) => [plan, { fixedLimit: 1, rollingLimit: 2, rollingWindow: 5 }]),
      ),
    }
    const writes = await run(name, `ZEN_LIMITS_BACKUP={}\nZEN_LIMITS=${JSON.stringify(limits)}`)
    expect(writes).toHaveLength(1)
    expect(
      JSON.parse(
        name === "promote-limits.ts" ? writes[0] : writes[0].slice('ZEN_LIMITS="'.length, -1).replaceAll('\\"', '"'),
      ),
    ).toEqual(limits)
  },
)
