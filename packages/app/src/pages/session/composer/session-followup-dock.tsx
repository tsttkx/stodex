import { For, Show, createSignal } from "solid-js"
import { DropdownMenu } from "@stodex-ai/ui/dropdown-menu"
import { Icon } from "@stodex-ai/ui/icon"
import { useLanguage } from "@/context/language"
import type { SessionComposerFollowupDock } from "./session-composer-region-controller"
import "./session-followup-dock.css"

export function SessionFollowupDock(props: SessionComposerFollowupDock) {
  const language = useLanguage()
  const [collapsed, setCollapsed] = createSignal(false)
  const label = () => language.plural("session.followupDock.summary", props.items.length)
  const steer = () => language.t("settings.general.row.followup.option.steer")

  return (
    <section data-component="session-followup-dock" aria-label={label()}>
      <Show when={!collapsed()} fallback={
        <button type="button" class="queue-summary" aria-expanded="false" onClick={() => setCollapsed(false)}>
          <Icon name="chevron-right" size="small" />{label()}
        </button>
      }>
        <ul class="queue-list" aria-label={label()}>
          <For each={props.items}>{(item) => (
            <li class="queue-row" aria-busy={props.sending === item.id}>
              <svg class="queue-glyph" viewBox="0 0 16 16" fill="none" aria-hidden="true">
                <path d="M2.5 3v6.5h10m-2.5-2.5 2.5 2.5-2.5 2.5M6 3h5M6 6h3" />
              </svg>
              <Show when={item.thumbnail}>{(src) => <img class="queue-thumbnail" src={src()} alt="" />}</Show>
              <span class="queue-text" title={item.text}>{item.text}</span>
              <button type="button" class="queue-action queue-steer" disabled={!!props.sending}
                title={language.t("web.settings.busySend.steer")} onClick={() => props.onSend(item.id)}>
                <svg viewBox="0 0 16 16" fill="none" aria-hidden="true">
                  <path d="M2.5 4v2a2 2 0 0 0 2 2h8m-3-3 3 3-3 3" />
                </svg>
                {steer()}
              </button>
              <button type="button" class="queue-action" disabled={!!props.sending} aria-label={language.t("common.delete")}
                title={language.t("common.delete")} onClick={() => props.onRemove(item.id)}>
                <Icon name="trash" size="small" />
              </button>
              <DropdownMenu placement="top-end">
                <DropdownMenu.Trigger class="queue-action" disabled={!!props.sending} aria-label={language.t("common.moreOptions")}>
                  <svg viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">
                    <circle cx="3.5" cy="8" r="1" /><circle cx="8" cy="8" r="1" /><circle cx="12.5" cy="8" r="1" />
                  </svg>
                </DropdownMenu.Trigger>
                <DropdownMenu.Portal>
                  <DropdownMenu.Content>
                    <DropdownMenu.Item onSelect={() => props.onEdit(item.id)}>
                      <Icon name="edit" size="small" />{language.t("session.followupDock.edit")}
                    </DropdownMenu.Item>
                    <DropdownMenu.Item onSelect={() => setCollapsed(true)}>
                      <Icon name="collapse" size="small" />{language.t("session.followupDock.collapse")}
                    </DropdownMenu.Item>
                  </DropdownMenu.Content>
                </DropdownMenu.Portal>
              </DropdownMenu>
            </li>
          )}</For>
        </ul>
      </Show>
    </section>
  )
}
