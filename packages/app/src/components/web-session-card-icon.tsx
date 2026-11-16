import { Switch, Match, createUniqueId } from "solid-js"
import sourcesMask from "./session-icons/sources-mask.png"
import disclosureMask from "./session-icons/disclosure-mask.png"
import moreMask from "./session-icons/more-mask.png"
import plusMask from "./session-icons/plus-mask.png"
import expandMask from "./session-icons/expand-mask.png"
import closeMask from "./session-icons/close-mask.png"
import tabCloseMask from "./session-icons/tab-close-mask.png"

const referenceMasks = {
  sources: sourcesMask, disclosure: disclosureMask, more: moreMask, plus: plusMask,
  expand: expandMask, close: closeMask, "tab-close": tabCloseMask,
}

export function WebSessionCardIcon(props: {
  kind:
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
}) {
  const mask = createUniqueId()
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
      data-activity-icon={props.kind}
    >
      <Switch>
        <Match when={Object.hasOwn(referenceMasks, props.kind) && referenceMasks[props.kind as keyof typeof referenceMasks]}>
          {asset => <>
            <defs>
              <mask id={mask} maskUnits="userSpaceOnUse" x="0" y="0" width="16" height="16">
                <image href={asset()} width="16" height="16" />
              </mask>
            </defs>
            <rect width="16" height="16" stroke="none" fill="currentColor" mask={`url(#${mask})`} />
          </>}
        </Match>
        <Match when={props.kind === "images"}>
          <rect x="5.8" y="1.7" width="8.5" height="9" rx="1.7" />
          <rect x="1.6" y="5.3" width="9" height="9" rx="1.7" fill="var(--v2-background-bg-base)" />
          <circle cx="7.8" cy="8.1" r=".65" />
          <path d="m2.5 12 2.6-2.8 3.6 4.1" />
        </Match>
        <Match when={props.kind === "memory" || props.kind === "thinking"}>
          <path d="M8 3.5C6.7 1.2 3.2 2 3.5 4.5 1 5 1 8 2.8 9c-1 2.2.7 4.2 2.8 3.6C6 14.4 8 14.4 8 12V3.5Zm0 0c1.3-2.3 4.8-1.5 4.5 1 2.5.5 2.5 3.5.7 4.5 1 2.2-.7 4.2-2.8 3.6C10 14.4 8 14.4 8 12M3.5 4.5l1.8.6M2.8 9l2-.5M12.5 4.5l-1.8.6M13.2 9l-2-.5" />
        </Match>
        <Match when={props.kind === "activity"}>
          <circle cx="4.5" cy="4.5" r="2.2" />
          <circle cx="11.5" cy="4.5" r="2.2" />
          <circle cx="4.5" cy="11.5" r="2.2" />
          <circle cx="11.5" cy="11.5" r="2.2" />
        </Match>
        <Match when={props.kind === "read"}>
          <path d="M4 1.5h5l3 3v10H4zM9 1.5v3h3M6 7h4M6 9.5h4M6 12h2.5" />
        </Match>
        <Match when={props.kind === "workflow"}>
          <rect x="6" y="1" width="4" height="4" rx="1" />
          <rect x="1" y="11" width="4" height="4" rx="1" />
          <rect x="11" y="11" width="4" height="4" rx="1" />
          <path d="M8 5v3M3 11V8h10v3" />
        </Match>
        <Match when={props.kind === "subagents"}>
          <rect x="3" y="3" width="10" height="7" rx="3" />
          <path d="M3 14v-1a3 3 0 0 1 3-3h4a3 3 0 0 1 3 3v1M6 1v2M10 1v2M6 6h.1M10 6h.1" />
        </Match>
        <Match when={props.kind === "edit"}>
          <path d="m10.4 2.4 3.2 3.2M2 14l1-4L10.7 2.3a1.6 1.6 0 0 1 2.3 0l.7.7a1.6 1.6 0 0 1 0 2.3L6 13l-4 1Z" />
        </Match>
        <Match when={props.kind === "context"}>
          <circle cx="2" cy="2" r="1" fill="currentColor" stroke="none" />
          <path d="M2 5v6.5A2.5 2.5 0 0 0 4.5 14H8M6 2h5.5A2.5 2.5 0 0 1 14 4.5V11M6 6h4M6 9h2.5" />
          <circle cx="14" cy="14" r="1" fill="currentColor" stroke="none" />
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
