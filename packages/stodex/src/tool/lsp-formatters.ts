import { relative } from "path"
import { fileURLToPath } from "node:url"
import {
  type CallHierarchyIncomingCall,
  type CallHierarchyItem,
  type CallHierarchyOutgoingCall,
  DocumentSymbol,
  Hover,
  Location,
  LocationLink,
  type MarkedString,
  type MarkupContent,
  Range,
  type SymbolInformation,
  type SymbolKind,
} from "vscode-languageserver-types"
const logForDebugging = (..._args: unknown[]) => undefined
const errorMessage = (error: unknown) => (error instanceof Error ? error.message : String(error))
const plural = (count: number, singular: string) => (count === 1 ? singular : `${singular}s`)

/**
 * Formats a file URI as a relative path when possible, preserving other URIs.
 * Handles URI decoding and gracefully falls back to un-decoded path if malformed.
 * Only uses relative paths when shorter and not starting with ../../
 */
function formatUri(uri: string | undefined, cwd?: string): string {
  // Handle undefined/null URIs - this indicates malformed LSP data
  if (!uri) {
    // NOTE: This should ideally be caught earlier with proper error logging
    // This is a defensive backstop in the formatting layer
    logForDebugging("formatUri called with undefined URI - indicates malformed LSP server response", { level: "warn" })
    return "<unknown location>"
  }

  // Filesystem conversion would change non-file identities or discard URI components.
  if (!/^file:/i.test(uri) || uri.includes("?") || uri.includes("#")) return uri

  let filePath = uri
  try {
    filePath = fileURLToPath(uri)
  } catch {
    // Unsupported authorities must not become local relative paths.
    if (/^file:\/\/[^/]/i.test(uri)) return uri

    // Keep the existing tolerance for synthetic POSIX paths on Windows and malformed escapes.
    filePath = uri.replace(/^file:\/\//i, "")
    if (/^\/[A-Za-z]:/.test(filePath)) filePath = filePath.slice(1)
    try {
      filePath = decodeURIComponent(filePath)
    } catch (error) {
      const errorMsg = errorMessage(error)
      logForDebugging(`Failed to decode LSP URI '${uri}': ${errorMsg}. Using un-decoded path: ${filePath}`, {
        level: "warn",
      })
    }
  }

  // Convert to relative path if cwd is provided
  if (cwd) {
    // Normalize separators to forward slashes for consistent display output
    const relativePath = relative(cwd, filePath).replaceAll("\\", "/")
    // Only use relative path if it's shorter and doesn't start with ../..
    if (relativePath.length < filePath.length && !relativePath.startsWith("../../")) {
      return relativePath
    }
  }

  // Normalize separators to forward slashes for consistent display output
  return filePath.replaceAll("\\", "/")
}

/**
 * Groups items by their file URI.
 * Generic helper that works with both Location[] and SymbolInformation[]
 */
function groupByFile<T extends { uri: string } | { location: { uri: string } }>(
  items: T[],
  cwd?: string,
): Map<string, T[]> {
  const byFile = new Map<string, T[]>()
  for (const item of items) {
    const uri = "uri" in item ? item.uri : item.location.uri
    const filePath = formatUri(uri, cwd)
    const existingItems = byFile.get(filePath)
    if (existingItems) {
      existingItems.push(item)
    } else {
      byFile.set(filePath, [item])
    }
  }
  return byFile
}

/**
 * Formats a Location with file path and line/character position
 */
function formatLocation(location: Location, cwd?: string): string {
  const filePath = formatUri(location.uri, cwd)
  const line = location.range.start.line + 1 // Convert to 1-based
  const character = location.range.start.character + 1 // Convert to 1-based
  return `${filePath}:${line}:${character}`
}

/**
 * Converts LocationLink to Location format for consistent handling
 */
function locationLinkToLocation(link: LocationLink): Location {
  return {
    uri: link.targetUri,
    range: link.targetSelectionRange || link.targetRange,
  }
}

function isRange(value: unknown): value is Range {
  return (
    Range.is(value) &&
    [value.start.line, value.start.character, value.end.line, value.end.character].every(Number.isInteger) &&
    (value.start.line < value.end.line ||
      (value.start.line === value.end.line && value.start.character <= value.end.character))
  )
}

function isLocation(value: unknown): value is Location {
  return Location.is(value) && typeof value.uri === "string" && value.uri.length > 0 && isRange(value.range)
}

function isSymbolInformation(value: unknown): value is SymbolInformation {
  return (
    !!value &&
    typeof value === "object" &&
    "name" in value &&
    typeof value.name === "string" &&
    "kind" in value &&
    typeof value.kind === "number" &&
    "location" in value &&
    isLocation(value.location)
  )
}

function isCallHierarchyItem(value: unknown): value is CallHierarchyItem {
  return (
    !!value &&
    typeof value === "object" &&
    "name" in value &&
    typeof value.name === "string" &&
    "kind" in value &&
    typeof value.kind === "number" &&
    "uri" in value &&
    typeof value.uri === "string" &&
    value.uri.length > 0 &&
    "range" in value &&
    isRange(value.range) &&
    "selectionRange" in value &&
    isRange(value.selectionRange)
  )
}

/**
 * Formats goToDefinition result
 * Can return Location, LocationLink, or arrays of either
 */
export function formatGoToDefinitionResult(result: unknown, cwd?: string): string {
  const locations = (Array.isArray(result) ? result : [result])
    .map((item) => (LocationLink.is(item) ? locationLinkToLocation(item) : item))
    .filter(isLocation)
  if (locations.length === 0) {
    return "No definition found. This may occur if the cursor is not on a symbol, or if the definition is in an external library not indexed by the LSP server."
  }

  if (locations.length === 1) return `Defined in ${formatLocation(locations[0], cwd)}`
  return `Found ${locations.length} definitions:\n${locations.map((loc) => `  ${formatLocation(loc, cwd)}`).join("\n")}`
}

/**
 * Formats findReferences result
 */
export function formatFindReferencesResult(result: unknown, cwd?: string): string {
  const validLocations = Array.isArray(result) ? result.filter(isLocation) : []

  if (validLocations.length === 0) {
    return "No references found. This may occur if the symbol has no usages, or if the LSP server has not fully indexed the workspace."
  }

  if (validLocations.length === 1) {
    return `Found 1 reference:\n  ${formatLocation(validLocations[0], cwd)}`
  }

  // Group references by file
  const byFile = groupByFile(validLocations, cwd)

  const lines: string[] = [`Found ${validLocations.length} references across ${byFile.size} files:`]

  for (const [filePath, locations] of byFile) {
    lines.push(`\n${filePath}:`)
    for (const loc of locations) {
      const line = loc.range.start.line + 1
      const character = loc.range.start.character + 1
      lines.push(`  Line ${line}:${character}`)
    }
  }

  return lines.join("\n")
}

/**
 * Extracts text content from MarkupContent or MarkedString
 */
function extractMarkupText(contents: MarkupContent | MarkedString | MarkedString[]): string {
  if (Array.isArray(contents)) {
    return contents
      .map((item) => {
        if (typeof item === "string") {
          return item
        }
        return item.value
      })
      .join("\n\n")
  }

  if (typeof contents === "string") {
    return contents
  }

  if ("kind" in contents) {
    // MarkupContent
    return contents.value
  }

  // MarkedString object
  return contents.value
}

/**
 * Formats hover result
 */
export function formatHoverResult(result: unknown, _cwd?: string): string {
  const hovers = (Array.isArray(result) ? result : [result])
    .filter(Hover.is)
    .filter((hover) => !hover.range || isRange(hover.range))
  if (hovers.length === 0) {
    return "No hover information available. This may occur if the cursor is not on a symbol, or if the LSP server has not fully indexed the file."
  }

  return hovers
    .map((hover) => {
      const content = extractMarkupText(hover.contents)
      if (!hover.range) return content
      return `Hover info at ${hover.range.start.line + 1}:${hover.range.start.character + 1}:\n\n${content}`
    })
    .join("\n\n")
}

/**
 * Maps SymbolKind enum to readable string
 */
function symbolKindToString(kind: SymbolKind): string {
  const kinds: Record<SymbolKind, string> = {
    [1]: "File",
    [2]: "Module",
    [3]: "Namespace",
    [4]: "Package",
    [5]: "Class",
    [6]: "Method",
    [7]: "Property",
    [8]: "Field",
    [9]: "Constructor",
    [10]: "Enum",
    [11]: "Interface",
    [12]: "Function",
    [13]: "Variable",
    [14]: "Constant",
    [15]: "String",
    [16]: "Number",
    [17]: "Boolean",
    [18]: "Array",
    [19]: "Object",
    [20]: "Key",
    [21]: "Null",
    [22]: "EnumMember",
    [23]: "Struct",
    [24]: "Event",
    [25]: "Operator",
    [26]: "TypeParameter",
  }
  return kinds[kind] || "Unknown"
}

/**
 * Formats a single DocumentSymbol with indentation
 */
function formatDocumentSymbolNode(symbol: unknown, indent: number = 0): string[] {
  if (!DocumentSymbol.is(symbol) || !isRange(symbol.range) || !isRange(symbol.selectionRange)) return []
  const lines: string[] = []
  const prefix = "  ".repeat(indent)
  const kind = symbolKindToString(symbol.kind)

  let line = `${prefix}${symbol.name} (${kind})`
  if (symbol.detail) {
    line += ` ${symbol.detail}`
  }

  const symbolLine = symbol.range.start.line + 1
  line += ` - Line ${symbolLine}`

  lines.push(line)

  // Recursively format children
  if (symbol.children && symbol.children.length > 0) {
    for (const child of symbol.children) {
      lines.push(...formatDocumentSymbolNode(child, indent + 1))
    }
  }

  return lines
}

/**
 * Formats documentSymbol result (hierarchical outline)
 * Handles both DocumentSymbol[] (hierarchical, with range) and SymbolInformation[] (flat, with location.range)
 * per LSP spec which allows textDocument/documentSymbol to return either format
 */
export function formatDocumentSymbolResult(result: unknown, cwd?: string): string {
  const symbols = Array.isArray(result) ? result : []
  const outline = symbols.flatMap((symbol) => formatDocumentSymbolNode(symbol))
  const flat = symbols.filter(isSymbolInformation)
  if (outline.length === 0 && flat.length === 0) {
    return "No symbols found in document. This may occur if the file is empty, not supported by the LSP server, or if the server has not fully indexed the file."
  }

  return [
    ...(outline.length ? ["Document symbols:", ...outline] : []),
    ...(flat.length ? [formatWorkspaceSymbolResult(flat, cwd)] : []),
  ].join("\n")
}

/**
 * Formats workspaceSymbol result (flat list of symbols)
 */
export function formatWorkspaceSymbolResult(result: unknown, cwd?: string): string {
  const validSymbols = Array.isArray(result) ? result.filter(isSymbolInformation) : []

  if (validSymbols.length === 0) {
    return "No symbols found in workspace. This may occur if the workspace is empty, or if the LSP server has not finished indexing the project."
  }

  const lines: string[] = [`Found ${validSymbols.length} ${plural(validSymbols.length, "symbol")} in workspace:`]

  // Group by file
  const byFile = groupByFile(validSymbols, cwd)

  for (const [filePath, symbols] of byFile) {
    lines.push(`\n${filePath}:`)
    for (const symbol of symbols) {
      const kind = symbolKindToString(symbol.kind)
      const line = symbol.location.range.start.line + 1
      let symbolLine = `  ${symbol.name} (${kind}) - Line ${line}`

      // Add container name if available
      if (symbol.containerName) {
        symbolLine += ` in ${symbol.containerName}`
      }

      lines.push(symbolLine)
    }
  }

  return lines.join("\n")
}

/**
 * Formats a CallHierarchyItem with its location
 * Validates URI before formatting to handle malformed LSP data
 */
function formatCallHierarchyItem(item: CallHierarchyItem, cwd?: string): string {
  // Validate URI - handle undefined/null gracefully
  if (!item.uri) {
    logForDebugging("formatCallHierarchyItem: CallHierarchyItem has undefined URI", { level: "warn" })
    return `${item.name} (${symbolKindToString(item.kind)}) - <unknown location>`
  }

  const filePath = formatUri(item.uri, cwd)
  const line = item.range.start.line + 1
  const kind = symbolKindToString(item.kind)
  let result = `${item.name} (${kind}) - ${filePath}:${line}`
  if (item.detail) {
    result += ` [${item.detail}]`
  }
  return result
}

/**
 * Formats prepareCallHierarchy result
 * Returns the call hierarchy item(s) at the given position
 */
export function formatPrepareCallHierarchyResult(result: unknown, cwd?: string): string {
  const items = Array.isArray(result) ? result.filter(isCallHierarchyItem) : []
  if (items.length === 0) {
    return "No call hierarchy item found at this position"
  }

  if (items.length === 1) {
    return `Call hierarchy item: ${formatCallHierarchyItem(items[0], cwd)}`
  }

  const lines = [`Found ${items.length} call hierarchy items:`]
  for (const item of items) {
    lines.push(`  ${formatCallHierarchyItem(item, cwd)}`)
  }
  return lines.join("\n")
}

/**
 * Formats incomingCalls result
 * Shows all functions/methods that call the target
 */
export function formatIncomingCallsResult(result: unknown, cwd?: string): string {
  const items = Array.isArray(result)
    ? result.filter(
        (call): call is CallHierarchyIncomingCall =>
          !!call && typeof call === "object" && isCallHierarchyItem(call.from),
      )
    : []
  if (items.length === 0) {
    return "No incoming calls found (nothing calls this function)"
  }

  const lines = [`Found ${items.length} incoming ${plural(items.length, "call")}:`]

  // Group by file
  const byFile = new Map<string, CallHierarchyIncomingCall[]>()
  for (const call of items) {
    if (!call.from) {
      logForDebugging("formatIncomingCallsResult: CallHierarchyIncomingCall has undefined from field", {
        level: "warn",
      })
      continue
    }
    const filePath = formatUri(call.from.uri, cwd)
    const existing = byFile.get(filePath)
    if (existing) {
      existing.push(call)
    } else {
      byFile.set(filePath, [call])
    }
  }

  for (const [filePath, calls] of byFile) {
    lines.push(`\n${filePath}:`)
    for (const call of calls) {
      if (!call.from) {
        continue // Already logged above
      }
      const kind = symbolKindToString(call.from.kind)
      const line = call.from.range.start.line + 1
      let callLine = `  ${call.from.name} (${kind}) - Line ${line}`

      // Show call sites within the caller
      const ranges = Array.isArray(call.fromRanges) ? call.fromRanges.filter(isRange) : []
      if (ranges.length > 0) {
        const callSites = ranges.map((r) => `${r.start.line + 1}:${r.start.character + 1}`).join(", ")
        callLine += ` [calls at: ${callSites}]`
      }

      lines.push(callLine)
    }
  }

  return lines.join("\n")
}

/**
 * Formats outgoingCalls result
 * Shows all functions/methods called by the target
 */
export function formatOutgoingCallsResult(result: unknown, cwd?: string): string {
  const items = Array.isArray(result)
    ? result.filter(
        (call): call is CallHierarchyOutgoingCall => !!call && typeof call === "object" && isCallHierarchyItem(call.to),
      )
    : []
  if (items.length === 0) {
    return "No outgoing calls found (this function calls nothing)"
  }

  const lines = [`Found ${items.length} outgoing ${plural(items.length, "call")}:`]

  // Group by file
  const byFile = new Map<string, CallHierarchyOutgoingCall[]>()
  for (const call of items) {
    if (!call.to) {
      logForDebugging("formatOutgoingCallsResult: CallHierarchyOutgoingCall has undefined to field", { level: "warn" })
      continue
    }
    const filePath = formatUri(call.to.uri, cwd)
    const existing = byFile.get(filePath)
    if (existing) {
      existing.push(call)
    } else {
      byFile.set(filePath, [call])
    }
  }

  for (const [filePath, calls] of byFile) {
    lines.push(`\n${filePath}:`)
    for (const call of calls) {
      if (!call.to) {
        continue // Already logged above
      }
      const kind = symbolKindToString(call.to.kind)
      const line = call.to.range.start.line + 1
      let callLine = `  ${call.to.name} (${kind}) - Line ${line}`

      // Show call sites within the current function
      const ranges = Array.isArray(call.fromRanges) ? call.fromRanges.filter(isRange) : []
      if (ranges.length > 0) {
        const callSites = ranges.map((r) => `${r.start.line + 1}:${r.start.character + 1}`).join(", ")
        callLine += ` [called from: ${callSites}]`
      }

      lines.push(callLine)
    }
  }

  return lines.join("\n")
}
