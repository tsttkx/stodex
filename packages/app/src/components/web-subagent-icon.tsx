import { createMemo, For, Match, Switch } from "solid-js"

/** Stable color and silhouette keep each row recognizable across sorting and refreshes. */
export function WebSubagentIcon(props: { seed: string }) {
  const variant = createMemo(
    () => [...props.seed].reduce((value, char) => (value * 31 + char.charCodeAt(0)) >>> 0, 0) % 6,
  )
  const colors = ["#f47787", "#eb92c8", "#a68be4", "#69a8ed", "#ebc542", "#61bdc8"]
  return (
    <svg
      class="web-subagents-avatar"
      width="22"
      height="22"
      viewBox="0 0 24 24"
      fill="currentColor"
      style={{ color: colors[variant()] }}
      aria-hidden="true"
    >
      <Switch>
        <Match when={variant() === 2}>
          <path d="m12 1 6 6-6 6-6-6Zm-5 5 6 6-6 6-6-6Zm10 0 6 6-6 6-6-6Zm-5 5 6 6-6 6-6-6Z" opacity=".55" />
          <circle cx="12" cy="7" r="2.4" />
          <circle cx="12" cy="12" r="2.4" />
          <circle cx="12" cy="17" r="2.4" />
        </Match>
        <Match when={variant() === 3}>
          <For each={[0, 90, 180, 270]}>
            {(angle) => <path transform={`rotate(${angle} 12 12)`} d="M12 3c6-3 12 5 6 9-1-5-6-2-6-9Z" opacity=".8" />}
          </For>
          <circle cx="12" cy="12" r="2" />
        </Match>
        <Match when={variant() === 4}>
          <For each={[0, 45, 90, 135, 180, 225, 270, 315]}>
            {(angle) => <rect x="10.7" y="1" width="2.6" height="8" rx="1.3" transform={`rotate(${angle} 12 12)`} />}
          </For>
          <circle cx="12" cy="12" r="2" />
        </Match>
        <Match when={true}>
          <For each={[0, 60, 120, 180, 240, 300]}>
            {(angle) => (
              <ellipse
                cx="12"
                cy="6"
                rx="3.1"
                ry="4.5"
                transform={`rotate(${angle} 12 12)`}
                opacity={variant() === 1 ? ".7" : ".85"}
              />
            )}
          </For>
          <circle cx="12" cy="12" r="2.3" fill="white" opacity=".8" />
        </Match>
      </Switch>
    </svg>
  )
}
