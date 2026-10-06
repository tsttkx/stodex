import { Show } from "solid-js"
import { Portal } from "solid-js/web"
import { Icon } from "@stodex-ai/ui/v2/icon"
import { IconButtonV2 } from "@stodex-ai/ui/v2/icon-button-v2"
import { MenuV2 } from "@stodex-ai/ui/v2/menu-v2"
import { useTitlebarRightMount } from "../titlebar"
import { useLanguage } from "@/context/language"
import { useCommand } from "@/context/command"

export function WebWorkbenchHeader(props: { width: number; expanded: boolean; expand: () => void; close: () => void }) {
  const mount = useTitlebarRightMount("stodex-workbench-header")
  const language = useLanguage()
  const command = useCommand()
  return (
    <Show when={mount()}>
      {(target) => (
        <Portal mount={target()}>
          <div class="web-workbench-header" data-expanded={props.expanded} style={{ width: `${props.width}px` }}>
            <strong>{language.t("session.workbench.title")}</strong>
            <div class="flex-1" />
            <MenuV2 placement="bottom-end">
              <MenuV2.Trigger
                as={IconButtonV2}
                icon={<Icon name="plus" />}
                variant="ghost-muted"
                aria-label={language.t("session.workbench.add")}
              />
              <MenuV2.Portal>
                <MenuV2.Content>
                  <MenuV2.Item onSelect={() => command.trigger("file.open")}>
                    {language.t("command.file.open")}
                  </MenuV2.Item>
                  <MenuV2.Item onSelect={() => command.trigger("terminal.new")}>
                    {language.t("command.terminal.new")}
                  </MenuV2.Item>
                  <MenuV2.Item onSelect={() => command.trigger("review.toggle")}>
                    {language.t("command.review.toggle")}
                  </MenuV2.Item>
                </MenuV2.Content>
              </MenuV2.Portal>
            </MenuV2>
            <IconButtonV2
              icon={<Icon name={props.expanded ? "collapse" : "expand"} />}
              variant="ghost-muted"
              aria-label={language.t(props.expanded ? "session.workbench.restore" : "session.workbench.expand")}
              onClick={props.expand}
            />
            <IconButtonV2
              icon={<Icon name="close" />}
              variant="ghost-muted"
              aria-label={language.t("session.workbench.close")}
              onClick={props.close}
            />
          </div>
        </Portal>
      )}
    </Show>
  )
}
