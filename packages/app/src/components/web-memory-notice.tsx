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
        <svg
          class="web-memory-chevron"
          width="12"
          height="12"
          viewBox="0 0 12 12"
          fill="none"
          stroke="currentColor"
          aria-hidden="true"
        >
          <path d="m4.5 3 3 3-3 3" />
        </svg>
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
