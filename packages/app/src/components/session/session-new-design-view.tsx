import { Show, type JSX } from "solid-js"
import { WordmarkV2 } from "@stodex-ai/ui/v2/wordmark-v2"
import { Mark } from "@stodex-ai/ui/logo"
import { NEW_SESSION_CONTENT_WIDTH } from "@/pages/session/new-session-layout"
import { useLanguage } from "@/context/language"

export function NewSessionDesignView(props: {
  children: JSX.Element
  web?: boolean
  directory?: string
  projectName?: string
}) {
  const language = useLanguage()
  return (
    <div data-component="session-new-design" class="relative size-full overflow-hidden bg-v2-background-bg-deep ">
      <div class="absolute inset-x-0 top-[25.375%] flex justify-center px-6">
        <div class={NEW_SESSION_CONTENT_WIDTH} classList={{ "web-new-session-content": props.web }}>
          <Show when={props.web} fallback={<WordmarkV2 class="h-auto w-full text-v2-icon-icon-base" />}>
            <div class="web-welcome">
              <Mark class="web-welcome-mark" />
              <h1>
                {language.t("web.project.welcomeBefore")}{" "}
                <span title={props.directory}>
                  {props.projectName || props.directory?.split(/[\\/]/).filter(Boolean).at(-1) || "Stodex"}
                </span>{" "}
                {language.t("web.project.welcomeAfter")}
              </h1>
            </div>
          </Show>
          <div class="mt-8" classList={{ "web-new-session-composer": props.web }}>
            {props.children}
          </div>
        </div>
      </div>
    </div>
  )
}
