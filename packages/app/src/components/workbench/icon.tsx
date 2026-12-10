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
  name: keyof typeof glyphs | "workflows" | "page" | "right-pane" | "video"
  size?: number
}) {
  const glyph = () => {
    const name = props.name
    return name === "workflows" || name === "page" || name === "right-pane" || name === "video" ? undefined : glyphs[name]
  }
  return <Show when={glyph()} fallback={
    <svg width={props.size ?? 18} height={props.size ?? 18} viewBox="0 0 24 24" fill="none" stroke="currentColor"
      stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" data-workbench-icon={props.name}>
      <Show when={props.name === "workflows"}><WorkflowGlyph /></Show>
      <Show when={props.name === "video"}>
        <rect x="2" y="4" width="20" height="16" rx="3.5" />
        <path d="M10 8.5 15.5 12 10 15.5Z" />
      </Show>
      <Show when={props.name === "page"}><rect x="4.5" y="2.5" width="15" height="19" rx="4"/><path d="M8.5 9h7m-7 4h4"/></Show>
      <Show when={props.name === "right-pane"}><rect x="3" y="4.5" width="18" height="15" rx="4"/><path d="M16.3 8.2v7.6"/></Show>
    </svg>
  }>{name => <InterfaceIcon name={name()} size={props.size ?? 18} data-workbench-icon={props.name} />}</Show>
}
