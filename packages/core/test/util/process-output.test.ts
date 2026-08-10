import { describe, expect, test } from "bun:test"
import { createProcessOutputDecoder, decodeProcessOutput } from "../../src/util/process-output"

const gbk = new Uint8Array([0x4f, 0x4b, 0x0a, 0x33, 0x20, 0xd6, 0xd0, 0xce, 0xc4, 0xd3, 0xb0, 0xcf, 0xec])
const ambiguous = new Uint8Array([0x33, 0x20, 0xd3, 0xb0, 0xcf, 0xec, 0x0a])

describe("process output decoding", () => {
  test("falls back to GB18030 for invalid UTF-8 on Windows", () => {
    expect(decodeProcessOutput(gbk, "win32")).toBe("OK\n3 中文影响")
  })

  test("keeps UTF-8 output unchanged on Windows", () => {
    expect(decodeProcessOutput(new TextEncoder().encode("OK\n3 中文影响"), "win32")).toBe("OK\n3 中文影响")
  })

  test("detects GBK when a multibyte character is split across chunks", () => {
    const decoder = createProcessOutputDecoder("win32")
    expect(decoder.write(gbk.slice(0, 5))).toBe("OK\n3 ")
    expect(decoder.write(gbk.slice(5, 6))).toBe("")
    expect(decoder.write(gbk.slice(6))).toBe("中文影响")
    expect(decoder.end()).toBe("")
  })

  test("does not lock UTF-8 when a chunk ends after GBK bytes that are temporarily valid UTF-8", () => {
    const decoder = createProcessOutputDecoder("win32")
    expect(decoder.write(ambiguous.slice(0, 4))).toBe("")
    expect(decoder.write(ambiguous.slice(4))).toBe("3 影响\n")
    expect(decoder.end()).toBe("")
  })
})
