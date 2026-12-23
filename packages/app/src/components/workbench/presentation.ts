import { createContext, onMount, useContext, type Accessor } from "solid-js"

export type WorkbenchPage = "library" | "workflows" | "experience"

export function isWorkbenchPage(page: string | undefined): page is WorkbenchPage {
  return page === "library" || page === "workflows" || page === "experience"
}

export function requestedWorkbenchItem(id: string | undefined, legacyPending: () => boolean) {
  return id && /^wsi_[a-f0-9]{12}_[a-f0-9-]{36}$/.test(id) && !legacyPending() ? id : undefined
}

export function libraryEntryPending(input: {
  requested?: string
  selected?: string
  folder?: string
  preview: boolean
  error: string
}) {
  // On first mount the router has the item before the read effect can set loading.
  // Do not announce a ready catalog during that gap or while the read is in flight.
  return !!input.requested && /^wsi_[a-f0-9]{12}_[a-f0-9-]{36}$/.test(input.requested) &&
    !input.selected && !input.folder && !input.preview && !input.error
}

type LibrarySourceEntry = {
  id: string
  kind: string
  title: string
  parentID?: string
  parentTitle?: string
}

export function librarySourceTitles(loaded: readonly LibrarySourceEntry[], visible: readonly LibrarySourceEntry[]) {
  const titles = new Map<string, string>()
  // A search can return children without their parent. Keep names from the
  // current listing ahead of cached names, and reuse them for local drafts.
  for (const entries of [loaded, visible]) {
    for (const entry of entries) {
      if (entry.parentID && entry.parentTitle) titles.set(entry.parentID, entry.parentTitle)
      if (entry.kind === "space" || entry.kind === "folder" || entry.kind === "page") titles.set(entry.id, entry.title)
    }
  }
  return titles
}

export const WorkbenchPresentation = createContext<{
  activity: Accessor<string | undefined>
  mount: (page: WorkbenchPage) => void
}>()

/** Register only after the destination can paint content or its actionable error. */
export function WorkbenchContentReady(props: { page: WorkbenchPage }) {
  const presentation = useContext(WorkbenchPresentation)
  onMount(() => presentation?.mount(props.page))
  return null
}
