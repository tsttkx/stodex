import { Match, Switch } from "solid-js"
import { fileExtension } from "@/utils/web-file-link"

export function libraryFileIcon(path?: string) {
  const format = fileExtension(path ?? "")
  if (["html", "htm"].includes(format)) return "site"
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

export function WorkbenchIcon(props: {
  name: "page" | "right-pane" | "library" | "workflows" | "experience" | "file" | "info" | "search" | "plus" | "back" | "check" | "image" | "open" | "draft" | "published" | "code" | "site" | "slides" | "sheet" | "space" | "folder" | "star" | "trash" | "grid" | "list" | "history"
  size?: number
}) {
  return (
    <svg
      width={props.size ?? 18}
      height={props.size ?? 18}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      stroke-width="1.5"
      stroke-linecap="round"
      stroke-linejoin="round"
      aria-hidden="true"
      data-workbench-icon={props.name}
    >
      <Switch>
        <Match when={props.name === "library"}>
          <path d="M4 7h6l2 2h8v11H4Zm4 0 1-4 10 2 1 4" />
        </Match>
        <Match when={props.name === "workflows"}>
          <WorkflowGlyph />
        </Match>
        <Match when={props.name === "experience"}>
          <path d="M12 20s-3-5-8-4V4c5-1 8 4 8 4s3-5 8-4v12c-5-1-8 4-8 4Zm0-12v12" />
        </Match>
        <Match when={props.name === "right-pane"}>
          <rect x="3" y="4.5" width="18" height="15" rx="4" />
          <path d="M16.3 8.2v7.6" />
        </Match>
        <Match when={props.name === "page"}>
          <rect x="4.5" y="2.5" width="15" height="19" rx="4" />
          <path d="M8.5 9h7m-7 4h4" />
        </Match>
        <Match when={props.name === "file"}>
          <path d="M5 3h9l5 5v13H5Zm9 0v6h5M8 13h8m-8 4h6" />
        </Match>
        <Match when={props.name === "info"}>
          <circle cx="12" cy="12" r="9" />
          <path d="M12 11v5m0-8h.01" />
        </Match>
        <Match when={props.name === "code"}>
          <path d="m8 7-5 5 5 5m8-10 5 5-5 5M14 5l-4 14" />
        </Match>
        <Match when={props.name === "site"}>
          <circle cx="12" cy="12" r="9" />
          <path d="M3 12h18M12 3a14 14 0 0 1 0 18 14 14 0 0 1 0-18Z" />
        </Match>
        <Match when={props.name === "slides"}>
          <path d="M4 5h16v11H4Zm8 11v4m-4 1 4-3 4 3" />
        </Match>
        <Match when={props.name === "sheet"}>
          <path d="M4 4h16v16H4Zm0 5h16M4 14h16M10 9v11" />
        </Match>
        <Match when={props.name === "space"}>
          <path d="M4 8 12 4l8 4-8 4ZM4 12l8 4 8-4M4 16l8 4 8-4" />
        </Match>
        <Match when={props.name === "grid"}>
          <path d="M4 4h6v6H4zM14 4h6v6h-6zM4 14h6v6H4zM14 14h6v6h-6z" />
        </Match>
        <Match when={props.name === "list"}>
          <path d="M9 6h11M9 12h11M9 18h11M4 6h.1M4 12h.1M4 18h.1" />
        </Match>
        <Match when={props.name === "history"}>
          <circle cx="12" cy="12" r="8" />
          <path d="M12 7v5l-2.5 2.5" />
        </Match>
        <Match when={props.name === "folder"}>
          <path d="M3 6h6l2 2h10v11H3Z" />
        </Match>
        <Match when={props.name === "star"}>
          <path d="m12 3 2.7 5.5 6.1.9-4.4 4.3 1 6.1-5.4-2.9-5.4 2.9 1-6.1L3.2 9.4l6.1-.9Z" />
        </Match>
        <Match when={props.name === "trash"}>
          <path d="M4 6h16M9 6V3h6v3M6 6l1 15h10l1-15M10 10v7m4-7v7" />
        </Match>
        <Match when={props.name === "search"}>
          <circle cx="10" cy="10" r="6" />
          <path d="m15 15 5 5" />
        </Match>
        <Match when={props.name === "plus"}>
          <path d="M12 5v14M5 12h14" />
        </Match>
        <Match when={props.name === "back"}>
          <path d="m14 6-6 6 6 6" />
        </Match>
        <Match when={props.name === "open"}>
          <path d="M13 5h6v6m0-6-8 8m-2-6H5v12h12v-4" />
        </Match>
        <Match when={props.name === "draft"}>
          <path stroke-width="1.7" d="m4.25 19.75 1.05-4.6L15.95 4.5a2.15 2.15 0 0 1 3.05 0l.5.5a2.15 2.15 0 0 1 0 3.05L8.85 18.7l-4.6 1.05Zm9.8-13.35 3.55 3.55" />
        </Match>
        <Match when={props.name === "published"}>
          <path stroke-width="1.7" d="M12 15V3.75m-4 4 4-4 4 4M5 13.75v4.5A2.25 2.25 0 0 0 7.25 20.5h9.5A2.25 2.25 0 0 0 19 18.25v-4.5" />
        </Match>
        <Match when={props.name === "check"}>
          <path d="m6 12 4 4 8-8" />
        </Match>
        <Match when={props.name === "image"}>
          <rect x="3" y="3" width="18" height="18" rx="3" />
          <circle cx="8" cy="8" r="1" />
          <path d="m3 17 5-5 4 3 4-6 5 6" />
        </Match>
      </Switch>
    </svg>
  )
}
