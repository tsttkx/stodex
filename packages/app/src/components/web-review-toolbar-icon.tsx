import { Match, Switch, splitProps, type ComponentProps } from "solid-js"
import { Tooltip } from "@stodex-ai/ui/tooltip"

export function WebReviewToolbarButton(props: ComponentProps<"button"> & { label: string }) {
  const [local, rest] = splitProps(props, ["label", "children"])
  return (
    <Tooltip value={local.label} placement="top" contentClass="web-review-tooltip">
      <button type="button" {...rest} aria-label={local.label}>
        {local.children}
      </button>
    </Tooltip>
  )
}

export function WebReviewToolbarIcon(props: {
  kind: "more" | "search" | "refresh" | "wrap" | "expand" | "diff" | "folder"
  layout?: "unified" | "split" | "auto"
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
      data-review-icon={props.kind}
    >
      <Switch>
        <Match when={props.kind === "more"}>
          <circle cx="3" cy="8" r=".8" fill="currentColor" stroke="none" />
          <circle cx="8" cy="8" r=".8" fill="currentColor" stroke="none" />
          <circle cx="13" cy="8" r=".8" fill="currentColor" stroke="none" />
        </Match>
        <Match when={props.kind === "search"}>
          <path d="M7.5 13H4a1 1 0 0 1-1-1V3a1 1 0 0 1 1-1h5l3 3v2M9 2v3h3" />
          <circle cx="10.5" cy="10.5" r="2.5" />
          <path d="m12.3 12.3 2 2" />
        </Match>
        <Match when={props.kind === "refresh"}>
          <path d="M13 6a5.2 5.2 0 0 0-8.8-2M13 2.5V6H9.5M3 10a5.2 5.2 0 0 0 8.8 2M3 13.5V10h3.5" />
        </Match>
        <Match when={props.kind === "wrap"}>
          <path d="M2 5h5a2 2 0 0 1 0 4H2m2-2L2 9l2 2M12 3v10" />
        </Match>
        <Match when={props.kind === "expand"}>
          <path d="M4 3v10M2 5l2-2 2 2m-4 6 2 2 2-2M9 4h4M9 8h3M9 12h2" />
        </Match>
        <Match when={props.kind === "diff"}>
          <rect x="2" y="2.5" width="12" height="11" rx="2" />
          <Switch>
            <Match when={props.layout === "auto"}>
              <path d="M4 5h8l-8 6Z" fill="#df9c9c" stroke="none" />
              <path d="M12 5v6H4Z" fill="#9bcfa5" stroke="none" />
            </Match>
            <Match when={props.layout === "split"}>
              <path d="M5.5 5v6" stroke="#df9c9c" stroke-width="3" />
              <path d="M10.5 5v6" stroke="#9bcfa5" stroke-width="3" />
            </Match>
            <Match when={true}>
              <path d="M4 6h8" stroke="#df9c9c" stroke-width="2" />
              <path d="M4 10h8" stroke="#9bcfa5" stroke-width="2" />
            </Match>
          </Switch>
        </Match>
        <Match when={props.kind === "folder"}>
          <path d="M5 5V3.5h4l1.5 1.5H14v7M2 6h3.5L7 7.5h5v6H2z" />
        </Match>
      </Switch>
    </svg>
  )
}
