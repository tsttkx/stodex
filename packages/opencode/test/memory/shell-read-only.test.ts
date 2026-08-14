import { describe, expect, test } from "bun:test"
import { MemoryShellReadOnly } from "@/memory/shell-read-only"

describe("MemoryShellReadOnly", () => {
  test("allows CCB read-only ripgrep flags", () => {
    expect(MemoryShellReadOnly.check('rg -n -S --glob "*.ts" pattern src')).toBe(true)
    expect(MemoryShellReadOnly.check("rg -A20 --max-count=5 pattern file")).toBe(true)
  })

  test("rejects ripgrep preprocessors", () => {
    expect(MemoryShellReadOnly.check("rg --pre evil pattern file")).toBe(false)
    expect(MemoryShellReadOnly.check("rg --pre=evil pattern file")).toBe(false)
    expect(MemoryShellReadOnly.check("rg --pre-glob '*.md' pattern file")).toBe(false)
  })

  test("rejects quoted and escaped ripgrep preprocessors after shell parsing", () => {
    expect(MemoryShellReadOnly.checkParsed('rg "--pre=evil" pattern file', [[
      { type: "command_name", text: "rg" },
      { type: "string", text: '"--pre=evil"' },
      { type: "word", text: "pattern" },
      { type: "word", text: "file" },
    ]])).toBe(false)
    expect(MemoryShellReadOnly.checkParsed("rg \\--pre=evil pattern file", [[
      { type: "command_name", text: "rg" },
      { type: "word", text: "\\--pre=evil" },
      { type: "word", text: "pattern" },
      { type: "word", text: "file" },
    ]])).toBe(false)
    expect(MemoryShellReadOnly.checkParsed("rg \"--\"pre=evil pattern file", [[
      { type: "command_name", text: "rg" },
      { type: "concatenation", text: '\"--\"pre=evil' },
      { type: "word", text: "pattern" },
      { type: "word", text: "file" },
    ]])).toBe(false)
  })

  test("rejects unknown and malformed ripgrep flags", () => {
    expect(MemoryShellReadOnly.check("rg --unknown pattern file")).toBe(false)
    expect(MemoryShellReadOnly.check("rg --max-count nope pattern file")).toBe(false)
    expect(MemoryShellReadOnly.check("rg --json=value pattern file")).toBe(false)
  })
})
