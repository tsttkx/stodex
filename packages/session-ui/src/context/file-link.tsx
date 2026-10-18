import { createContext, useContext, type JSX } from "solid-js"

export type FileLinkInput = { href: string; title: string; id?: string; mime?: string; inline?: boolean }

export const FileLinkContext = createContext<{
  matches: (href: string) => boolean
  render: (input: FileLinkInput) => JSX.Element
}>()

export const useFileLink = () => useContext(FileLinkContext)
