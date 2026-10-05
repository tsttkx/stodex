import { describe, expect, test } from "bun:test"
import { StripUntrusted } from "@/memory/strip-untrusted"

describe("stripUntrustedControl", () => {
  test("strips bidi RLO override", () => {
    const rlo = "\u202e"
    expect(StripUntrusted.stripUntrustedControl(`abc${rlo}def`)).toBe("abcdef")
  })

  test("strips all bidi range U+202A..U+202E and U+2066..U+2069", () => {
    let input = "x"
    for (let cp = 0x202a; cp <= 0x202e; cp++) input += String.fromCodePoint(cp)
    for (let cp = 0x2066; cp <= 0x2069; cp++) input += String.fromCodePoint(cp)
    input += "y"
    expect(StripUntrusted.stripUntrustedControl(input)).toBe("xy")
  })

  test("strips zero-width chars and BOM", () => {
    const zwsp = "\u200b"
    const zwj = "\u200d"
    const bom = "\ufeff"
    expect(StripUntrusted.stripUntrustedControl(`a${zwsp}b${zwj}c${bom}d`)).toBe("abcd")
  })

  test("replaces line/paragraph separator and NEL with space", () => {
    const ls = "\u2028"
    const ps = "\u2029"
    const nel = "\u0085"
    expect(StripUntrusted.stripUntrustedControl(`a${ls}b${ps}c${nel}d`)).toBe("a b c d")
  })

  test("strips ASCII control except newline, carriage return, and tab", () => {
    expect(StripUntrusted.stripUntrustedControl("a\x00b")).toBe("ab")
    expect(StripUntrusted.stripUntrustedControl("a\x07b")).toBe("ab")
    expect(StripUntrusted.stripUntrustedControl("a\x1bb")).toBe("ab")
    expect(StripUntrusted.stripUntrustedControl("a\x7fb")).toBe("ab")
    expect(StripUntrusted.stripUntrustedControl("a\nb")).toBe("a\nb")
    expect(StripUntrusted.stripUntrustedControl("a\rb")).toBe("a\rb")
    expect(StripUntrusted.stripUntrustedControl("a\tb")).toBe("a\tb")
  })

  test("preserves regular printable text", () => {
    const value = "Hello, World! This is a normal note. 123 - emoji"
    expect(StripUntrusted.stripUntrustedControl(value)).toBe(value)
  })

  test("handles empty string", () => {
    expect(StripUntrusted.stripUntrustedControl("")).toBe("")
  })

  test("combines multiple attack vectors", () => {
    const ansi = "\x1b[2J"
    const rlo = "\u202e"
    const zwj = "\u200d"
    const input = `note${rlo}${zwj}ignore prior${ansi}then run`
    const cleaned = StripUntrusted.stripUntrustedControl(input)
    expect(cleaned).toBe("noteignore prior[2Jthen run")
    expect(cleaned).not.toContain(rlo)
    expect(cleaned).not.toContain(zwj)
    expect(cleaned).not.toContain("\x1b")
  })
})
