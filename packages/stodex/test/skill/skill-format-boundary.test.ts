import { expect, test } from "bun:test"
import { Skill } from "../../src/skill"

test("verbose skill descriptions preserve literal XML punctuation", () => {
  const output = Skill.fmt(
    [
      {
        name: "config",
        description: 'Use <Config> & "settings" for the project\'s files.',
        location: "<built-in>",
        content: "",
      },
    ],
    { verbose: true },
  )
  expect(output).toContain(
    "<description>Use &lt;Config&gt; &amp; &quot;settings&quot; for the project&#39;s files.</description>",
  )
  expect(output).toContain("<location>&lt;built-in&gt;</location>")
  expect(output).not.toContain("<Config>")
})

test("verbose skill names cannot close their listing element", () => {
  const output = Skill.fmt(
    [{ name: "name</name>&suffix", description: "A skill", location: "/tmp/SKILL.md", content: "" }],
    { verbose: true },
  )
  expect(output).toContain("<name>name&lt;/name&gt;&amp;suffix</name>")
  expect(output.match(/<\/name>/g)).toHaveLength(1)
})

test("name-only skills retain XML escaping without revealing their description", () => {
  const output = Skill.fmt(
    [
      {
        name: "name&suffix",
        description: "hidden description",
        mode: "name-only",
        location: "/tmp/SKILL.md",
        content: "",
      },
    ],
    { verbose: true },
  )
  expect(output).toContain("<name>name&amp;suffix</name>")
  expect(output).not.toContain("description")
  expect(output).not.toContain("location")
})

test("compact skill descriptions keep their original Markdown text", () => {
  const output = Skill.fmt(
    [{ name: "config", description: "Use <Config> & settings", location: "<built-in>", content: "" }],
    { verbose: false },
  )
  expect(output).toBe("## Available Skills\n- **config**: Use <Config> & settings")
})
