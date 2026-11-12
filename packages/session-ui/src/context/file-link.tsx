import { createContext, useContext, type JSX } from "solid-js"

export type FileLinkInput = {
  href: string
  title: string
  id?: string
  mime?: string
  inline?: boolean
  code?: boolean
}

export const FileLinkContext = createContext<{
  references?: () => readonly string[] | undefined
  matches: (href: string) => boolean
  render: (input: FileLinkInput) => JSX.Element
  matchesCode?: (text: string, kind?: "path" | "url") => boolean
  renderCode?: (text: string) => JSX.Element
}>()

export const useFileLink = () => useContext(FileLinkContext)
