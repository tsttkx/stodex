import { InterfaceIcon } from "@stodex-ai/ui/interface-icon"
import { Match, Show, Switch, splitProps, type ComponentProps } from "solid-js"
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

const reviewGlyphs = {
  more: "ellipsis", search: "search", refresh: "refresh-cw", wrap: "wrap-text",
  expand: "maximize-2", folder: "folder",
} as const

export function WebReviewToolbarIcon(props: {
  kind: "more" | "search" | "refresh" | "wrap" | "expand" | "diff" | "folder"
  layout?: "unified" | "split" | "auto"
}) {
  return <Show when={props.kind === "diff"} fallback={
    <InterfaceIcon name={reviewGlyphs[props.kind as keyof typeof reviewGlyphs]} data-review-icon={props.kind} />
  }>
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
    </svg>
  </Show>
}
