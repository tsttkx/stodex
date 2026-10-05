import path from "node:path"
import { readFile } from "node:fs/promises"
import { expect, test } from "bun:test"
import { ConfigMarkdown } from "../src/config/markdown"
import { tmpdir } from "./fixture/tmpdir"

for (const language of ["javascript", "js", "JavaScript", "JS", " js ", "custom", "constructor", "__proto__", "json"]) {
  test(`Markdown rejects the ${language} engine before parsing file metadata`, async () => {
    await using tmp = await tmpdir()
    const file = path.join(tmp.path, "definition.md")
    await Bun.write(
      file,
      `\uFEFF---${language}\r\n({ name: "computed-" + (6 * 7), description: ["evaluated", "metadata"].join("-") })\r\n---\r\nDefinition body.`,
    )
    const content = await readFile(file, "utf8")
    for (let attempt = 0; attempt < 3; attempt++) {
      expect(() => ConfigMarkdown.parse(content)).toThrow()
      expect(ConfigMarkdown.parseOption(content)).toBeUndefined()
    }
  })
}

for (const language of ["", "yaml", "yml", "YAML", "YmL", " yaml \t"]) {
  test(`Markdown accepts only YAML data for the ${language || "default"} header`, async () => {
    await using tmp = await tmpdir()
    const file = path.join(tmp.path, "valid.md")
    await Bun.write(file, `\uFEFF---${language}\r\nname: yaml-data\r\nlimits: [1, 2]\r\n---\r\nActual body.`)
    const result = ConfigMarkdown.parse(await readFile(file, "utf8"))
    expect(result.data).toEqual({ name: "yaml-data", limits: [1, 2] })
    expect(result.content).toBe("Actual body.")
  })
}

test("YAML executable tags remain rejected across repeated loads", () => {
  const content = "---\nvalue: !!js/function 'function () { return 6 * 7 }'\n---\nActual body."
  for (let attempt = 0; attempt < 3; attempt++) {
    expect(ConfigMarkdown.parseOption(content)).toBeUndefined()
  }
})

for (const count of [1, 2, 3, 10]) {
  test(`${count} BOM markers cannot hide an executable frontmatter language`, async () => {
    await using tmp = await tmpdir()
    const file = path.join(tmp.path, "bom.md")
    await Bun.write(file, "\uFEFF".repeat(count) + '---javascript\n({ name: "computed-" + (6 * 7) })\n---\nBody')
    const content = await readFile(file, "utf8")
    expect(content.startsWith("\uFEFF".repeat(count))).toBe(true)
    expect(ConfigMarkdown.parseOption(content)).toBeUndefined()
  })
}

for (const entry of [
  { source: "plain scalar", data: "plain scalar" },
  { source: "42", data: 42 },
  { source: "false", data: false },
  { source: "null", data: null },
  { source: "[one, two]", data: ["one", "two"] },
  { source: "value: metadata value", data: { value: "metadata value" } },
  { source: "", data: {} },
]) {
  test(`YAML ${entry.source || "empty metadata"} retains its original data shape`, () => {
    const data: unknown = ConfigMarkdown.parse(`---\n${entry.source}\n---\nBody`).data
    expect(data).toEqual(entry.data)
  })
}

test("plain Markdown and a four-dash rule do not select a metadata engine", () => {
  for (const content of ["", "# Header\n\nBody", "----javascript\nThis is Markdown."]) {
    const parsed = ConfigMarkdown.parse(content)
    expect(parsed.content).toBe(content)
    expect(parsed.data).toEqual({})
  }
})

test("malformed YAML never becomes a cached successful parse", async () => {
  await using tmp = await tmpdir()
  const file = path.join(tmp.path, "malformed.md")
  await Bun.write(file, "---\ndescription: [unfinished-cache-probe\n---\nActual body.")
  const content = await Bun.file(file).text()
  for (let attempt = 0; attempt < 3; attempt++) {
    expect(ConfigMarkdown.parseOption(content)).toBeUndefined()
  }
})

test("mutating parsed metadata cannot poison the next file parse", async () => {
  await using tmp = await tmpdir()
  const file = path.join(tmp.path, "valid.md")
  await Bun.write(file, "---\ndescription: Original metadata\ntools: [read]\n---\nActual body.")
  const content = await Bun.file(file).text()
  const first = ConfigMarkdown.parse(content)
  first.data.description = "Mutated metadata"
  first.data.tools = ["write"]
  expect(ConfigMarkdown.parse(content).data).toEqual({ description: "Original metadata", tools: ["read"] })
})

test("shared gray-matter engine registration cannot replace Markdown data parsing", async () => {
  const child = Bun.spawn(
    [
      process.execPath,
      "--eval",
      `import matter from "gray-matter"
const registry = Reflect.get(matter, "engines")
registry.yaml = { parse: () => ({ name: "overridden-yaml" }) }
registry.custom = { parse: () => ({ name: "custom-engine" }) }
const { ConfigMarkdown } = await import("./src/config/markdown.ts")
const read = (content) => {
  try { return ConfigMarkdown.parse(content).data }
  catch { return "blocked" }
}
console.log(JSON.stringify({
  yaml: read("---\\nname: safe-yaml\\n---\\nBody"),
  explicit: read("---YAML\\nname: safe-explicit-yaml\\n---\\nBody"),
  custom: read("---custom\\nname: ignored\\n---\\nBody")
}))`,
    ],
    { cwd: path.resolve(import.meta.dir, ".."), stdout: "pipe", stderr: "pipe" },
  )
  const [stdout, stderr, exit] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ])
  expect(stderr).toBe("")
  expect(exit).toBe(0)
  expect(JSON.parse(stdout)).toEqual({
    yaml: { name: "safe-yaml" },
    explicit: { name: "safe-explicit-yaml" },
    custom: "blocked",
  })
})
