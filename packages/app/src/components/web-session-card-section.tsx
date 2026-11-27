import { DisclosurePanel } from "@/components/disclosure-panel"
import { createEffect, createUniqueId, Show, type JSX, type ParentProps } from "solid-js"
import { createStore } from "solid-js/store"
import { Icon } from "@stodex-ai/ui/icon"

export function WebSessionCardSection(
  props: ParentProps<{
    name: string
    title: string
    when: boolean
    actions?: JSX.Element
    reveal?: boolean
  }>,
) {
  const id = createUniqueId()
  const [state, setState] = createStore({ expanded: true })
  createEffect(() => {
    if (props.reveal) setState("expanded", true)
  })
  return (
    <Show when={props.when}>
      <section class="web-session-card-section" data-card-section={props.name}>
        <div class="web-session-card-section-heading">
          <button
            type="button"
            class="web-session-card-disclosure"
            aria-expanded={state.expanded}
            aria-controls={id}
            onClick={() => setState("expanded", (value) => !value)}
          >
            <span>{props.title}</span>
            <Icon name="chevron-right" size="small" />
          </button>
          {props.actions}
        </div>
        <DisclosurePanel id={id} open={state.expanded}>
          <div class="web-session-card-section-body">{props.children}</div>
        </DisclosurePanel>
      </section>
    </Show>
  )
}
