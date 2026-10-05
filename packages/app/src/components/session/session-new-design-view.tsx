import { Show, type JSX } from "solid-js"
import { WordmarkV2 } from "@stodex-ai/ui/v2/wordmark-v2"
import { NEW_SESSION_CONTENT_WIDTH } from "@/pages/session/new-session-layout"

export function NewSessionDesignView(props: { children: JSX.Element; web?: boolean }) {
  return (
    <div data-component="session-new-design" class="relative size-full overflow-hidden bg-v2-background-bg-deep ">
      <div class="absolute inset-x-0 top-[25.375%] flex justify-center px-6">
        <div class={NEW_SESSION_CONTENT_WIDTH}>
          <Show when={props.web} fallback={<WordmarkV2 class="h-auto w-full text-v2-icon-icon-base" />}>
            <h1 class="web-welcome">Stodex</h1>
          </Show>
          <div class="mt-8">{props.children}</div>
        </div>
      </div>
    </div>
  )
}
