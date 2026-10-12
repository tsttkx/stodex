import { describe, expect, test } from "bun:test"
import { partTextKey, readPartText } from "./message-part-text"

describe("readPartText", () => {
  test.each(["constructor", "__proto__", "toString"])("handles prototype-named part %s", (id) => {
    const part = { messageID: "message", id, text: "  fallback  " }
    expect(readPartText({}, part)).toBe("fallback")
    expect(readPartText({ [partTextKey(part)]: "  streamed  " }, part)).toBe("streamed")
    expect(readPartText({ [partTextKey(part)]: "" }, part)).toBe("")
  })

  test("returns empty string when accum is undefined and part text is undefined", () => {
    expect(readPartText(undefined, { messageID: "message", id: "part_1" })).toBe("")
  })

  test("returns trimmed part text when accum is undefined", () => {
    expect(readPartText(undefined, { messageID: "message", id: "part_1", text: "  hello  " })).toBe("hello")
  })

  test("prefers this message's accumulated value over part text", () => {
    const part = { messageID: "message", id: "part_1", text: "from part" }
    expect(readPartText({ [partTextKey(part)]: "  from accum  " }, part)).toBe("from accum")
  })

  test("does not use another message or an unqualified legacy entry for the same part ID", () => {
    const first = { messageID: "first", id: "txt-0", text: "first" }
    const second = { messageID: "second", id: "txt-0", text: "second" }
    const accum = { [partTextKey(first)]: "first streamed", "txt-0": "unowned stale text" }
    expect(readPartText(accum, first)).toBe("first streamed")
    expect(readPartText(accum, second)).toBe("second")
  })

  test("tuple keys cannot collide through separators or prototype names", () => {
    expect(partTextKey({ messageID: "a:b", id: "c" })).not.toBe(partTextKey({ messageID: "a", id: "b:c" }))
    expect(readPartText({}, { messageID: "constructor", id: "__proto__", text: "safe" })).toBe("safe")
  })

  test("returns empty string for whitespace-only text", () => {
    expect(readPartText(undefined, { messageID: "message", id: "part_1", text: "   \n\t  " })).toBe("")
  })

  test("trims leading and trailing whitespace", () => {
    expect(readPartText(undefined, { messageID: "message", id: "part_1", text: "\n  body  \n" })).toBe("body")
  })
})
