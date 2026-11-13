import { createContext, type Accessor } from "solid-js"

export const WebFileEditorToolbar = createContext<Accessor<HTMLDivElement | undefined>>()
