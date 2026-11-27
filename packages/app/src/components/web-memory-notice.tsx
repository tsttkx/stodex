import { InterfaceIcon } from "@stodex-ai/ui/interface-icon"
import { For } from "solid-js"
import { useLanguage } from "@/context/language"
import { WebSessionCardIcon } from "./web-session-card-icon"

export function WebMemoryNotice(props: { paths: string[] }) {
  const language = useLanguage()
  return (
    <details class="web-memory-notice" data-component="web-memory-notice">
      <summary>
        <WebSessionCardIcon kind="memory" />
        <span>{language.t("web.activity.memoryUpdated")}</span>
        <InterfaceIcon name="chevron-right" size={12} class="web-memory-chevron" />
      </summary>
      <ul>
        <For each={props.paths}>
          {(path) => (
            <li title={path}>
              <WebSessionCardIcon kind="read" />
              <span>{path}</span>
            </li>
          )}
        </For>
      </ul>
    </details>
  )
}
