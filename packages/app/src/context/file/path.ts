// Managed uploads have one generated directory per file. The parent listing
// distinguishes an empty file from a deleted one without scanning every asset.
export function isLibraryUploadPath(path: string) {
  return /^\.stodex\/workspace\/assets\/[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}\/(?!\.{1,2}$)[^/\\]+$/i.test(path)
}

export function stripFileProtocol(input: string) {
  if (!input.startsWith("file://")) return input
  return input.slice("file://".length)
}

export function stripQueryAndHash(input: string) {
  const hashIndex = input.indexOf("#")
  const queryIndex = input.indexOf("?")

  if (hashIndex !== -1 && queryIndex !== -1) {
    return input.slice(0, Math.min(hashIndex, queryIndex))
  }

  if (hashIndex !== -1) return input.slice(0, hashIndex)
  if (queryIndex !== -1) return input.slice(0, queryIndex)
  return input
}

export function unquoteGitPath(input: string) {
  if (!input.startsWith('"')) return input
  if (!input.endsWith('"')) return input
  const body = new TextEncoder().encode(input.slice(1, -1))
  const bytes: number[] = []

  for (let i = 0; i < body.length; i++) {
    const char = String.fromCharCode(body[i]!)
    if (char !== "\\") {
      bytes.push(char.charCodeAt(0))
      continue
    }

    const next = i + 1 < body.length ? String.fromCharCode(body[i + 1]!) : undefined
    if (!next) {
      bytes.push("\\".charCodeAt(0))
      continue
    }

    if (next >= "0" && next <= "7") {
      const chunk = String.fromCharCode(...body.slice(i + 1, i + 4))
      const match = chunk.match(/^[0-7]{1,3}/)
      if (!match) {
        bytes.push(next.charCodeAt(0))
        i++
        continue
      }
      bytes.push(parseInt(match[0], 8))
      i += match[0].length
      continue
    }

    const escaped =
      next === "n"
        ? "\n"
        : next === "r"
          ? "\r"
          : next === "t"
            ? "\t"
            : next === "b"
              ? "\b"
              : next === "f"
                ? "\f"
                : next === "v"
                  ? "\v"
                  : next === "\\" || next === '"'
                    ? next
                    : undefined

    bytes.push((escaped ?? next).charCodeAt(0))
    i++
  }

  return new TextDecoder().decode(new Uint8Array(bytes))
}

export function decodeFilePath(input: string) {
  try {
    return decodeURIComponent(input)
  } catch {
    return input
  }
}

export function encodeFilePath(filepath: string): string {
  // Normalize Windows paths: convert backslashes to forward slashes
  let normalized = filepath.replace(/\\/g, "/")

  // Handle Windows absolute paths (D:/path -> /D:/path for proper file:// URLs)
  if (/^[A-Za-z]:/.test(normalized)) {
    normalized = "/" + normalized
  }

  // Encode each path segment (preserving forward slashes as path separators)
  // Keep the colon in Windows drive letters (`/C:/...`) so downstream file URL parsers
  // can reliably detect drives.
  return normalized
    .split("/")
    .map((segment, index) => {
      if (index === 1 && /^[A-Za-z]:$/.test(segment)) return segment
      return encodeURIComponent(segment)
    })
    .join("/")
}

export function relativeFilePath(directory: string, file: string) {
  const root = directory.replaceAll("\\", "/")
  const path = file.replaceAll("\\", "/")
  const volume = /^(?:[a-z]:|\/\/[^/]+\/[^/]+|\/)/i
  const drive = root.match(volume)?.[0]
  const target = path.match(volume)?.[0]
  if (!target) return path
  if (!drive || drive.toLowerCase() !== target.toLowerCase()) return undefined
  const from = root.slice(drive.length).split("/").filter(Boolean)
  const to = path.slice(target.length).split("/").filter(Boolean)
  const equal = (a: string, b: string) => drive === "/" ? a === b : a.toLowerCase() === b.toLowerCase()
  const index = from.findIndex((part, i) => to[i] === undefined || !equal(part, to[i]!))
  const shared = index === -1 ? from.length : index
  return [...from.slice(shared).map(() => ".."), ...to.slice(shared)].join("/") || "."
}

export function createPathHelpers(scope: () => string) {
  const normalize = (input: string) => {
    const root = scope()

    const fileURL = input.startsWith("file://")
    let path = fileURL ? decodeFilePath(stripQueryAndHash(stripFileProtocol(input))) : unquoteGitPath(input)

    // Separator-agnostic prefix stripping for Cygwin/native Windows compatibility
    // Only case-insensitive on Windows (drive letter or UNC paths)
    const windows = /^[A-Za-z]:/.test(root) || root.startsWith("\\\\")
    if (fileURL && windows && /^\/[A-Za-z]:\//.test(path)) path = path.slice(1)
    const canonRoot = windows ? root.replace(/\\/g, "/").toLowerCase() : root.replace(/\\/g, "/")
    const canonPath = windows ? path.replace(/\\/g, "/").toLowerCase() : path.replace(/\\/g, "/")
    const inside =
      canonPath.startsWith(canonRoot) &&
      (canonRoot.endsWith("/") || canonPath === canonRoot || canonPath[canonRoot.length] === "/")
    if (inside) {
      // Slice from original path to preserve native separators
      path = path.slice(root.length)
    }

    if (path.startsWith("./") || path.startsWith(".\\")) {
      path = path.slice(2)
    }

    if (inside && (path.startsWith("/") || path.startsWith("\\"))) {
      path = path.slice(1)
    }
    return windows ? path.replace(/\\/g, "/") : path
  }

  const tab = (input: string) => {
    const path = normalize(input)
    return `file://${encodeFilePath(path)}`
  }

  const pathFromTab = (tabValue: string) => {
    if (!tabValue.startsWith("file://")) return
    return normalize(tabValue)
  }

  const normalizeDir = (input: string) => normalize(input).replace(/\/+$/, "")

  return {
    normalize,
    tab,
    pathFromTab,
    normalizeDir,
  }
}
