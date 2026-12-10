import { InterfaceIcon } from "@stodex-ai/ui/interface-icon"
import { For, Show, createSignal } from "solid-js"
import { DropdownMenu } from "@stodex-ai/ui/dropdown-menu"
import { Icon } from "@stodex-ai/ui/icon"
import { useLanguage } from "@/context/language"
import type { SessionComposerFollowupDock } from "./session-composer-region-controller"
import "./session-followup-dock.css"

export function SessionFollowupDock(props: SessionComposerFollowupDock) {
  const language = useLanguage()
  const [collapsed, setCollapsed] = createSignal(false)
  let summary: HTMLButtonElement | undefined
  let list: HTMLUListElement | undefined
  let collapsedFrom: string | undefined
  const label = () => language.plural("session.followupDock.summary", props.items.length)
  const steer = () => language.t("settings.general.row.followup.option.steer")

  return (
    <section data-component="session-followup-dock" aria-label={label()}>
      <Show when={!collapsed()} fallback={
        <button ref={summary} type="button" class="queue-summary" aria-expanded="false" onClick={() => {
          setCollapsed(false)
          const index = Math.max(0, props.items.findIndex(item => item.id === collapsedFrom))
          list?.children[index]?.querySelector<HTMLButtonElement>(".queue-more")?.focus({ preventScroll: true })
        }}>
          <Icon name="chevron-right" size="small" />{label()}
        </button>
      }>
        <ul ref={list} class="queue-list" aria-label={label()}>
          <For each={props.items}>{(item) => (
            <li class="queue-row" aria-busy={props.sending === item.id}>
              <InterfaceIcon name="list-end" class="queue-glyph" />
              <Show when={item.thumbnail}>{(src) => <img class="queue-thumbnail" src={src()} alt="" />}</Show>
              <span class="queue-text" title={item.text}>{item.text}</span>
              <Show when={item.sent} fallback={<button type="button" class="queue-action queue-steer" disabled={!!props.sending}
                title={language.t("web.settings.busySend.steer")} onClick={() => props.onSend(item.id)}>
                <InterfaceIcon name="corner-down-right" />
                {steer()}
              </button>}>
                <span class="queue-sent" role="status" title={language.t("session.followupDock.waiting")}>
                  <Icon name="check" size="small" />{language.t("session.followupDock.sent")}
                </span>
              </Show>
              <button type="button" class="queue-action" disabled={!!props.sending || item.sent} aria-label={language.t("common.delete")}
                title={language.t("common.delete")} onClick={() => props.onRemove(item.id)}>
                <Icon name="trash" size="small" />
              </button>
              <DropdownMenu placement="bottom-end" gutter={4} modal={false}>
                <DropdownMenu.Trigger class="queue-action queue-more" disabled={!!props.sending} aria-label={language.t("common.moreOptions")}>
                  <InterfaceIcon name="ellipsis" />
                </DropdownMenu.Trigger>
                <DropdownMenu.Portal>
                  <DropdownMenu.Content class="queue-row-menu">
                    <DropdownMenu.Item disabled={item.sent} onSelect={() => props.onEdit(item.id)}>
                      <Icon name="edit" size="small" />{language.t("session.followupDock.edit")}
                    </DropdownMenu.Item>
                    <DropdownMenu.Item onSelect={() => {
                      collapsedFrom = item.id
                      setCollapsed(true)
                      summary?.focus({ preventScroll: true })
                    }}>
                      <InterfaceIcon name="list-collapse" />
                      {language.t("session.followupDock.collapse")}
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
