import { expect, test } from "bun:test"
import { mkdir, mkdtemp, rm } from "node:fs/promises"
import { resolve, sep } from "node:path"
import { pathToFileURL } from "node:url"
import config from "../astro.config.mjs"

test("Astro build hook generates both actual schemas and surfaces generation failure", async () => {
  const root = resolve(".tmp")
  await mkdir(root, { recursive: true })
  const directory = await mkdtemp(`${root}${sep}schema-hook-`)
  const integration = config.integrations?.find((item) => item && "name" in item && item.name === "configSchema")
  if (!integration || !("hooks" in integration)) throw new Error("Missing config schema integration")
  const hook = integration.hooks["astro:build:done"]
  if (!hook) throw new Error("Missing config schema build hook")
  try {
    await hook({ dir: pathToFileURL(`${directory}${sep}`) } as Parameters<typeof hook>[0])
    for (const file of ["config.json", "tui.json"]) {
      const schema = await Bun.file(`${directory}${sep}${file}`).json()
      expect(schema.$schema).toBe("https://json-schema.org/draft/2020-12/schema")
      const definition = schema.$ref ? schema.$defs[schema.$ref.slice("#/$defs/".length)] : schema
      expect(definition.type).toBe("object")
      expect(Object.keys(definition.properties).length).toBeGreaterThan(0)
    }
    const invalid = `${directory}${sep}invalid`
    await mkdir(`${invalid}${sep}config.json`, { recursive: true })
    const error = await Promise.resolve(
      hook({ dir: pathToFileURL(`${invalid}${sep}`) } as Parameters<typeof hook>[0]),
    ).catch((error: unknown) => error)
    expect(error).toBeInstanceOf(Error)
    expect(String(error)).toContain("Config schema generation failed")
  } finally {
    if (!resolve(directory).startsWith(`${root}${sep}`)) throw new Error("Unexpected fixture path")
    await rm(directory, { recursive: true, force: true })
  }
}, 60_000)
