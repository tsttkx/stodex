import { describe, expect, test } from "bun:test"
import { coerceValue, Settings } from "@/tool/config-v2"

describe("Claude ConfigTool value coercion", () => {
  test("accepts Claude boolean spellings and rejects other values", () => {
    expect(coerceValue("boolean", "true")).toBe(true)
    expect(coerceValue("boolean", "FALSE")).toBe(false)
    expect(coerceValue("boolean", "yes")).toBeUndefined()
    expect(coerceValue("boolean", 1)).toBeUndefined()
  })

  test("keeps string settings textual", () => {
    expect(coerceValue("string", "sonnet")).toBe("sonnet")
    expect(coerceValue("string", 42)).toBe("42")
    expect(coerceValue("string", true)).toBe("true")
  })

  test("keeps Claude setting names and storage boundaries", () => {
    expect(Settings.autoCompactEnabled.path).toEqual(["compaction", "auto"])
    expect(Settings.fileCheckpointingEnabled.key).toBe("snapshot")
    expect(Settings.outputStyle.key).toBe("output_style")
    expect(Settings.theme.options).toContain("dark")
  })
})
