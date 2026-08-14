import { LocalMemory } from "@/memory/local"

export type Args =
  | { action: "list" }
  | { action: "create"; store: string }
  | { action: "store"; store: string; key: string; value: string }
  | { action: "fetch"; store: string; key: string }
  | { action: "entries"; store: string }
  | { action: "archive"; store: string }
  | { action: "invalid"; reason: string }

export const USAGE =
  "Usage: /local-memory list | create STORE | store STORE KEY VALUE | fetch STORE KEY | entries STORE | archive STORE"

export function parse(args: string): Args {
  const trimmed = args.trim()
  if (!trimmed || trimmed === "list") return { action: "list" }
  const tokens = trimmed.split(/\s+/)
  const subcommand = tokens[0]
  if (subcommand === "list") return { action: "list" }
  if (subcommand === "create") {
    const store = tokens[1]
    return store ? { action: "create", store } : { action: "invalid", reason: `create requires a store name. ${USAGE}` }
  }
  if (subcommand === "store") {
    const store = tokens[1]
    const key = tokens[2]
    const value = tokens.slice(3).join(" ")
    if (!store) return { action: "invalid", reason: `store requires a store name. ${USAGE}` }
    if (!key) return { action: "invalid", reason: `store requires a key. ${USAGE}` }
    if (!value) return { action: "invalid", reason: `store requires a value. ${USAGE}` }
    return { action: "store", store, key, value }
  }
  if (subcommand === "fetch") {
    const store = tokens[1]
    const key = tokens[2]
    if (!store) return { action: "invalid", reason: `fetch requires a store name. ${USAGE}` }
    if (!key) return { action: "invalid", reason: `fetch requires a key. ${USAGE}` }
    return { action: "fetch", store, key }
  }
  if (subcommand === "entries") {
    const store = tokens[1]
    return store ? { action: "entries", store } : { action: "invalid", reason: `entries requires a store name. ${USAGE}` }
  }
  if (subcommand === "archive") {
    const store = tokens[1]
    return store ? { action: "archive", store } : { action: "invalid", reason: `archive requires a store name. ${USAGE}` }
  }
  return { action: "invalid", reason: `Unknown sub-command "${subcommand}". ${USAGE}` }
}

export function execute(args: string) {
  try {
    if (args.trim() === "__about") return USAGE
    const parsed = parse(args)
    if (parsed.action === "list") {
      const stores = LocalMemory.listStores()
      return stores.length ? ["Local Memory Stores", ...stores.map((store) => `- ${store}`)].join("\n") : "No memory stores found."
    }
    if (parsed.action === "create") {
      LocalMemory.createStore(parsed.store)
      return `Store created: ${parsed.store}`
    }
    if (parsed.action === "store") {
      LocalMemory.setEntry(parsed.store, parsed.key, parsed.value)
      return `Stored entry "${parsed.key}" in store "${parsed.store}".`
    }
    if (parsed.action === "fetch") {
      const value = LocalMemory.getEntry(parsed.store, parsed.key)
      return value === null ? `Entry not found: ${parsed.store}/${parsed.key}` : `Entry fetched: ${parsed.store}/${parsed.key}\n${value}`
    }
    if (parsed.action === "entries") {
      const entries = LocalMemory.listEntries(parsed.store)
      return entries.length
        ? [`Entries in "${parsed.store}"`, ...entries.map((entry) => `- ${entry}`)].join("\n")
        : `No entries in "${parsed.store}".`
    }
    if (parsed.action === "archive") {
      LocalMemory.archiveStore(parsed.store)
      return `Archived store: ${parsed.store}`
    }
    return parsed.reason
  } catch (error) {
    return `Error: ${error instanceof Error ? error.message : String(error)}`
  }
}

export * as MemoryLocalCommand from "./local-command"
