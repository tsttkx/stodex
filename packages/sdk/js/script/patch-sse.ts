/** Keep the generated v1/v2 SSE parsers independent of network chunk boundaries. */
export function patchSse(source: string) {
  source = source.replaceAll("\r\n", "\n")
  if (source.includes("const trailingCarriageReturn = !done")) {
    if (
      !source.includes('if (trailingCarriageReturn) buffer += "\\r"') ||
      !/if \(done\) break\s+}\s+} finally \{/.test(source)
    ) {
      throw new Error("SSE newline patch is incomplete; generator output changed")
    }
    return source
  }
  const pattern =
    /if \(done\) break\s+buffer \+= value(?:\s+\/\/ Normalize line endings: CRLF -> LF, then CR -> LF\s+buffer = buffer\.replace\(\/\\r\\n\/g, "\\n"\)\.replace\(\/\\r\/g, "\\n"\))?(?=\s+const chunks = buffer\.split\("\\n\\n"\))/
  if (!pattern.test(source)) throw new Error("SSE newline patch did not apply; generator output changed")
  const normalized = source.replace(
    pattern,
    `buffer += value ?? ""
            // Keep a trailing CR until the next chunk distinguishes CRLF from CR.
            const trailingCarriageReturn = !done && buffer.endsWith("\\r")
            if (trailingCarriageReturn) buffer = buffer.slice(0, -1)
            buffer = buffer.replace(/\\r\\n/g, "\\n").replace(/\\r/g, "\\n")
            if (trailingCarriageReturn) buffer += "\\r"`,
  )
  const end = /\n(\s*)}\n(\s*)} finally \{/g
  const matches = [...normalized.matchAll(end)]
  if (matches.length !== 1) throw new Error("SSE completion patch did not apply; generator output changed")
  return normalized.replace(end, "\n$1  if (done) break\n$1}\n$2} finally {")
}
