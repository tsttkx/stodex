/** Preserve framing and release response streams when generated SSE consumers leave. */
export function patchSse(source: string) {
  return patchLifetime(patchFraming(source))
}

function patchFraming(source: string) {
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

function patchLifetime(source: string) {
  if (source.includes("// Close the source even when the consumer returns or event handling throws.")) {
    if (!source.includes("const attemptController = new AbortController()") ||
      !source.includes("await reader.cancel().catch(() => {})") || !source.includes("await response.body?.cancel().catch(() => {})"))
      throw new Error("SSE lifetime patch is incomplete; generator output changed")
    return source
  }
  const patches = [
    [
      /try \{(?=\s*const (?:response = await fetch|requestInit: RequestInit))/,
      `const attemptController = new AbortController()
      const requestSignal = AbortSignal.any([signal, attemptController.signal])
      try {`,
    ],
    [
      /if \(!response\.ok\) throw new Error\(`SSE failed: \$\{response\.status\} \$\{response\.statusText\}`\)/,
      `if (!response.ok) {
          attemptController.abort()
          await response.body?.cancel().catch(() => {})
          throw new Error(\`SSE failed: \${response.status} \${response.statusText}\`)
        }`,
    ],
    [
      /const abortHandler = \(\) => \{\s*try \{\s*(?:void )?reader\.cancel\(\)\s*} catch \{\s*\/\/ noop\s*}\s*}/,
      `const abortHandler = () => { void reader.cancel().catch(() => {}) }`,
    ],
    [
      /signal\.addEventListener\("abort", abortHandler\)/,
      `signal.addEventListener("abort", abortHandler)
        if (signal.aborted) abortHandler()`,
    ],
    [
      /signal\.removeEventListener\("abort", abortHandler\)\s*reader\.releaseLock\(\)/,
      `signal.removeEventListener("abort", abortHandler)
          // Close the source even when the consumer returns or event handling throws.
          // Bun may retain the HTTP connection after reader.cancel() alone.
          attemptController.abort()
          await reader.cancel().catch(() => {})
          reader.releaseLock()`,
    ],
    [
      /\/\/ connection failed or aborted; retry after delay/,
      `attemptController.abort()
        // connection failed or aborted; retry after delay`,
    ],
    [
      /if \(sseMaxRetryAttempts !== undefined && attempt >= sseMaxRetryAttempts\)/,
      `if (signal.aborted || (sseMaxRetryAttempts !== undefined && attempt >= sseMaxRetryAttempts))`,
    ],
  ] as const
  for (const [pattern, replacement] of patches) {
    if (!pattern.test(source)) throw new Error("SSE lifetime patch did not apply; generator output changed")
    source = source.replace(pattern, replacement)
  }
  const requestSignal = /headers,\s*signal(?=\s*[,}])/
  if (!requestSignal.test(source)) throw new Error("SSE request signal patch did not apply; generator output changed")
  source = source.replace(requestSignal, "headers, signal: requestSignal")
  return source
}
