import type { Path } from "@stodex-ai/sdk/v2/client"
import { useLanguage } from "@/context/language"
import { Show } from "solid-js"

export function WebDirectoryUnavailable(props: {
  directory: string
  status?: Path["directoryStatus"]
  error?: string
  onRetry?: () => void
}) {
  const language = useLanguage()
  return (
    <div
      data-component="web-directory-unavailable"
      role="status"
      class="shrink-0 mx-3 my-2 rounded-md border border-border-weak-base px-4 py-3 text-13-regular text-text-weak"
    >
      <div class="font-medium text-text-base">
        {language.t(props.error ? "common.requestFailed" : "web.directory.unavailable.title")}
      </div>
      <Show
        when={props.error}
        fallback={
          <>
            <div>
              {language.t(
                props.status === "missing"
                  ? "web.directory.missing"
                  : props.status === "not-directory"
                    ? "web.directory.notDirectory"
                    : "web.directory.inaccessible",
              )}
            </div>
            <div class="break-all">{props.directory}</div>
            <div>{language.t("web.directory.historyOnly")}</div>
          </>
        }
      >
        <div role="alert">{props.error}</div>
        <button type="button" class="mt-2 underline" onClick={() => props.onRetry?.()}>
          {language.t("web.settings.retry")}
        </button>
      </Show>
    </div>
  )
}
