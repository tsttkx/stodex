import { createContext, onMount, useContext, type Accessor } from "solid-js"

export type WorkbenchPage = "library" | "workflows" | "experience"

export function isWorkbenchPage(page: string | undefined): page is WorkbenchPage {
  return page === "library" || page === "workflows" || page === "experience"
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
