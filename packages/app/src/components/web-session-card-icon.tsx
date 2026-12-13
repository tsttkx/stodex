import { InterfaceIcon } from "@stodex-ai/ui/interface-icon"
import { Switch, Match } from "solid-js"
import { WorkflowGlyph } from "./workbench/icon"
// Keep the reference silhouettes in the original 16-unit grid at every display scale.
const referencePaths = {
  sources: "M10.1 4.5H6.8a1.5 1.5 0 0 0-1.5 1.5c0 .6.3 1 .8 1.4l3.8 2.2c.6.4.9.8.9 1.4a1.5 1.5 0 0 1-1.5 1.5H6 M14 4.5a1.85 1.85 0 1 1-3.7 0 1.85 1.85 0 1 1 3.7 0 M6 12a1.85 1.85 0 1 1-3.7 0A1.85 1.85 0 1 1 6 12",
  disclosure: "m6.5 4 4 4-4 4",
  more: "M3.5 8h.2M8 8h.2M12.5 8h.2",
  plus: "M8 2v12M2 8h12",
  expand: "M8.5 4.5h3v3M7.5 11.5h-3v-3",
  close: "m4 4 8 8m0-8-8 8",
  "tab-close": "m5 5 6 6m0-6-6 6",
} as const

const cardGlyphs = {
  library: "folder-open", experience: "book-open", video: "circle-play", model: "sparkles", skill: "bookmark",
  changes: "file-diff", terminal: "square-terminal", preview: "globe", details: "list-tree",
  edit: "pencil", context: "scan-text", subagents: "bot", activity: "layout-grid", read: "file-text",
  images: "images", memory: "brain", thinking: "sparkles", computer: "mouse-pointer-2",
} as const

export function WebSessionCardIcon(props: {
  kind:
    | "library"
    | "experience"
    | "video"
    | "model"
    | "skill"
    | "sources"
    | "disclosure"
    | "plus"
    | "expand"
    | "close"
    | "tab-close"
    | "more"
    | "changes"
    | "terminal"
    | "preview"
    | "details"
    | "edit"
    | "context"
    | "subagents"
    | "workflow"
    | "activity"
    | "read"
    | "images"
    | "memory"
    | "thinking"
    | "computer"
}) {
  const path = () => referencePaths[props.kind as keyof typeof referencePaths]
  return <Switch fallback={<InterfaceIcon name={cardGlyphs[props.kind as keyof typeof cardGlyphs]} data-activity-icon={props.kind} />}>
    <Match when={path()}>{outline =>
      <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor"
        stroke-width={props.kind === "more" ? 2.4 : 1.4} stroke-linecap="round" stroke-linejoin="round"
        aria-hidden="true" data-activity-icon={props.kind}>
        <path d={outline()} />
      </svg>}
    </Match>
    <Match when={props.kind === "workflow"}>
      <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-linecap="round"
        stroke-linejoin="round" aria-hidden="true" data-activity-icon={props.kind}><WorkflowGlyph compact /></svg>
    </Match>
  </Switch>
}
