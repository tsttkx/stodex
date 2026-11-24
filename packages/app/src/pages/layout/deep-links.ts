export const deepLinkEvent = "stodex:deep-link"
const uuid = "[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}"
const tableID = new RegExp(`^${uuid}$`)
const workbenchID = new RegExp(`^wsi_[a-f0-9]{12}_${uuid}$`)
const workspaceSlug = /^[A-Za-z0-9_-]{1,8192}$/

const parseUrl = (input: string) => {
  if (!input.startsWith("stodex://")) return
  if (typeof URL.canParse === "function" && !URL.canParse(input)) return
  try {
    return new URL(input)
  } catch {
    return
  }
}

export const parseDeepLink = (input: string) => {
  const url = parseUrl(input)
  if (!url) return
  if (url.hostname !== "open-project") return
  const directory = url.searchParams.get("directory")
  if (!directory) return
  return directory
}

export const parseNewSessionDeepLink = (input: string) => {
  const url = parseUrl(input)
  if (!url) return
  if (url.hostname !== "new-session") return
  const directory = url.searchParams.get("directory")
  if (!directory) return
  const prompt = url.searchParams.get("prompt") || undefined
  if (!prompt) return { directory }
  return { directory, prompt }
}

export function isLibraryTableAnchor(value: string) {
  return tableID.test(value)
}

export function parseLibraryTableDeepLink(input: string) {
  const url = parseUrl(input)
  if (!url || url.host !== "open-table" || url.username || url.password || url.hash) return
  if (url.pathname !== "" && url.pathname !== "/") return
  const fields = [...url.searchParams.keys()]
  if (new Set(fields).size !== fields.length || fields.some((name) => name !== "project" && name !== "item" && name !== "table")) return
  const project = url.searchParams.get("project")
  const item = url.searchParams.get("item")
  const table = url.searchParams.get("table")
  if (project !== null && !workspaceSlug.test(project)) return
  if (!item || !workbenchID.test(item) || !table || !isLibraryTableAnchor(table)) return
  return { item, table, ...(project ? { project } : {}) }
}

export function libraryTableDeepLink(link: NonNullable<ReturnType<typeof parseLibraryTableDeepLink>>) {
  const query = new URLSearchParams({ item: link.item, table: link.table })
  return `stodex://open-table?${query}`
}

export const collectOpenProjectDeepLinks = (urls: string[]) =>
  urls.map(parseDeepLink).filter((directory): directory is string => !!directory)

export const collectNewSessionDeepLinks = (urls: string[]) =>
  urls.map(parseNewSessionDeepLink).filter((link): link is { directory: string; prompt?: string } => !!link)

type StodexWindow = Window & {
  __STODEX__?: {
    deepLinks?: string[]
  }
}

export const drainPendingDeepLinks = (target: StodexWindow, accept: (url: string) => boolean = () => true) => {
  const pending = target.__STODEX__?.deepLinks ?? []
  if (pending.length === 0) return []
  const received = pending.filter(accept)
  if (target.__STODEX__) target.__STODEX__.deepLinks = pending.filter((url) => !accept(url))
  return received
}
