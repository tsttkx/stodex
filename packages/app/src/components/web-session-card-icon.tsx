import { Switch, Match } from "solid-js"

export function WebSessionCardIcon(props: {
  kind: "changes" | "terminal" | "preview" | "details" | "edit" | "context" | "subagents" | "workflow"
}) {
  return (
    <svg
      width="16"
      height="16"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      stroke-width="1.1"
      stroke-linecap="round"
      stroke-linejoin="round"
      aria-hidden="true"
    >
      <Switch>
        <Match when={props.kind === "workflow"}>
          <rect x="5.5" y="1" width="5" height="4" rx="1" />
          <path d="M8 5v3M3.5 11V8h9v3" />
          <rect x="1" y="11" width="5" height="4" rx="1" />
          <rect x="10" y="11" width="5" height="4" rx="1" />
        </Match>
        <Match when={props.kind === "subagents"}>
          <rect x="3" y="3" width="10" height="7" rx="3" />
          <path d="M3 14v-1a3 3 0 0 1 3-3h4a3 3 0 0 1 3 3v1M6 1v2M10 1v2M6 6h.1M10 6h.1" />
        </Match>
        <Match when={props.kind === "edit"}>
          <path d="m10.4 2.4 3.2 3.2M2 14l1-4L10.7 2.3a1.6 1.6 0 0 1 2.3 0l.7.7a1.6 1.6 0 0 1 0 2.3L6 13l-4 1Z" />
        </Match>
        <Match when={props.kind === "context"}>
          <path d="M4 2H2v12h2M12 2h2v12h-2M5 5h6M5 8h4M5 11h6" />
        </Match>
        <Match when={props.kind === "changes"}>
          <rect x="2" y="2" width="12" height="12" rx="2.5" />
          <path d="M5.5 6.5h5M8 4v5M5.5 11h5" />
        </Match>
        <Match when={props.kind === "terminal"}>
          <rect x="2" y="2" width="12" height="12" rx="2.5" />
          <path d="m4.5 5.5 2 2-2 2M8.5 10h3" />
        </Match>
        <Match when={props.kind === "preview"}>
          <circle cx="8" cy="8" r="6.5" />
          <ellipse cx="8" cy="8" rx="2.6" ry="6.5" />
          <path d="M1.5 8h13" />
        </Match>
        <Match when={props.kind === "details"}>
          <circle cx="3.5" cy="4.5" r="1.5" />
          <circle cx="3.5" cy="11.5" r="1.5" />
          <path d="M7.5 3h6M7.5 6h4M7.5 10h6M7.5 13h4" />
        </Match>
      </Switch>
    </svg>
  )
}
