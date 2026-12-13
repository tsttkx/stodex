import { InterfaceIcon } from "@stodex-ai/ui/interface-icon"
import { Show } from "solid-js"
import { fileExtension } from "@/utils/web-file-link"

export function libraryFileIcon(path?: string) {
  const format = fileExtension(path ?? "")
  if (["html", "htm"].includes(format)) return "site"
  if (path?.includes(".") && ["mp4", "webm", "mov", "mkv", "m4v", "avi", "wmv", "flv", "mpeg", "mpg", "ogv", "3gp", "m2ts"].includes(format)) return "video"
  if (["png", "jpg", "jpeg", "webp", "gif", "svg", "avif"].includes(format)) return "image"
  if (["xlsx", "xls", "csv", "ods"].includes(format)) return "sheet"
  if (["pptx", "ppt", "odp"].includes(format)) return "slides"
  return "file"
}

const formatPaths = {
  type: "M4 8V5h16v3M12 5v14M8 19h8",
  heading: "M5 5v14M19 5v14M5 12h14",
  quote: "M4 6h6v6c0 4-2 6-5 7M4 6v6h6M14 6h6v6c0 4-2 6-5 7M14 6v6h6",
  bold: "M6 4h7a4 4 0 0 1 0 8H6zM6 12h8a4 4 0 0 1 0 8H6z",
  italic: "M10 4h9M5 20h9M14.5 4l-5 16",
  underline: "M6 4v7a6 6 0 0 0 12 0V4M4 21h16",
  strikeThrough: "M17.5 7C16 2.5 6 2.5 6 7.5c0 1.5 1 2.5 3 3.2M15 13.3c2 .7 3 1.7 3 3.2 0 5-10 5-11.5.5M3 12h18",
}

export function LibraryFormatIcon(props: { name: keyof typeof formatPaths }) {
  return <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor"
    stroke-width={props.name === "bold" ? 2.6 : 1.8} stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
    <path d={formatPaths[props.name]} />
  </svg>
}

export function WorkflowGlyph(props: { compact?: boolean }) {
  return (
    <g data-workflow-glyph="" stroke-width={props.compact ? 1.95 : 1.7}>
      <path d="M6.75 10v4a3.75 3.75 0 0 0 3.75 3.75h2.5" />
      <rect data-workflow-source="" x="2.75" y="3" width="8" height="7" rx="2.15" />
      <rect x="13" y="14.25" width="8.25" height="7" rx="2.15" />
    </g>
  )
}

const glyphs = {
  library: "folder-open",
  experience: "book-open",
  file: "file-text",
  info: "info",
  search: "search",
  refresh: "refresh-cw",
  plus: "plus",
  back: "chevron-left",
  check: "check",
  image: "image",
  open: "external-link",
  draft: "pencil",
  published: "upload",
  code: "code-xml",
  site: "globe",
  slides: "presentation",
  sheet: "table-2",
  space: "layers",
  folder: "folder",
  star: "star",
  trash: "trash-2",
  grid: "layout-grid",
  list: "list",
  history: "history",
} as const

export function WorkbenchIcon(props: {
  name: keyof typeof glyphs | "workflows" | "page" | "right-pane" | "video" | "sort"
  size?: number
}) {
  const glyph = () => {
    const name = props.name
    return name === "workflows" || name === "page" || name === "right-pane" || name === "video" || name === "sort" ? undefined : glyphs[name]
  }
  return <Show when={glyph()} fallback={
    <svg width={props.size ?? 18} height={props.size ?? 18} viewBox="0 0 24 24" fill="none" stroke="currentColor"
      stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" data-workbench-icon={props.name}>
      <Show when={props.name === "workflows"}><WorkflowGlyph /></Show>
      <Show when={props.name === "sort"}><path d="M4 6h9M4 12h6M4 18h3M17 5v14m-4-4 4 4 4-4"/></Show>
      <Show when={props.name === "video"}>
        <rect x="2" y="4" width="20" height="16" rx="3.5" />
        <path d="M10 8.5 15.5 12 10 15.5Z" />
      </Show>
      <Show when={props.name === "page"}><rect x="4.5" y="2.5" width="15" height="19" rx="4"/><path d="M8.5 9h7m-7 4h4"/></Show>
      <Show when={props.name === "right-pane"}><rect x="3" y="4.5" width="18" height="15" rx="4"/><path d="M16.3 8.2v7.6"/></Show>
    </svg>
  }>{name => <InterfaceIcon name={name()} size={props.size ?? 18} data-workbench-icon={props.name} />}</Show>
}
