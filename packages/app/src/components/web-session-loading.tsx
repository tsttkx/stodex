import { WebLoading } from "@/components/web-loading"
import { useLanguage } from "@/context/language"

/** Keep the conversation frame visible while its directory is being resolved. */
export function WebSessionLoading() {
  const language = useLanguage()
  return (
    <div class="relative size-full flex flex-col" data-component="web-session-loading-frame" aria-busy="true">
      <div class="flex-1 min-h-0">
        <div class="web-session-loading" role="status" aria-label={language.t("common.loading")}>
          <span aria-hidden="true" />
        </div>
      </div>
      <div data-component="session-prompt-dock" class="w-full shrink-0 flex justify-center">
        <div class="w-full">
          <div data-component="session-composer" class="h-[100px] text-text-weak" inert>
            <div data-component="session-composer-text">
              <WebLoading label={language.t("prompt.loading")} />
            </div>
          </div>
        </div>
      </div>
    </div>
  )
}
